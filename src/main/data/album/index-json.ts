import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { albumIndexJsonSchema, AppError, type AlbumIndexJson } from '../../../renderer/contracts'
import { readJsonWithBackup, writeJsonAtomic } from '../util/atomic-json'
import { nowSeconds } from '../util/time'

/** 相册设置与元信息文件名。 */
const ALBUM_INDEX_JSON_NAME = 'index.json'
/** index.json 读缓存：按 mtime + size 失效，摘要路径避免重复读盘/解析/校验。 */
const indexJsonCache = new Map<string, { mtimeMs: number; size: number; value: AlbumIndexJson }>()
/** 去抖待写队列：同一相册短时间多次计数刷新只落最后一次原子写。 */
const pendingWrites = new Map<
    string,
    {
        readonly dataDir: string
        index: AlbumIndexJson
        readonly timer: ReturnType<typeof setTimeout>
    }
>()
const coalescedWriteDelayMs = 250

/**
 * 相册设置 JSON 路径。
 *
 * @param dataDir 相册数据目录
 * @returns index.json 绝对路径
 */
export function albumIndexJsonPath(dataDir: string): string {
    return join(dataDir, ALBUM_INDEX_JSON_NAME)
}

/**
 * 创建默认相册设置。
 *
 * @param options 相册 ID、名称与时钟
 * @returns 设置对象
 */
export function createAlbumIndexJson(options: {
    albumId: number
    name: string
    now?: number
}): AlbumIndexJson {
    const now = options.now ?? nowSeconds()
    return albumIndexJsonSchema.parse({
        album_id: options.albumId,
        name: options.name,
        formatVersion: 1,
        pixivMode: false,
        coverFileId: null,
        createdAt: now,
        updatedAt: now,
        revision: 0,
        maxFileId: 0,
        counts: { files: 0, tags: 0 },
        sequence: { next: 1, blockSize: 256, updatedAt: now },
        snapshot: { revision: 0, file: null, sha256: null, device: null },
        includedSegments: [],
    })
}

/**
 * 读取相册设置与元信息。
 *
 * @param dataDir 相册数据目录
 * @returns 设置对象
 * @throws {AppError} 文件缺失或字段非法时抛出
 */
export function readAlbumIndexJson(dataDir: string): AlbumIndexJson {
    const path = albumIndexJsonPath(dataDir)
    const pending = pendingWrites.get(path)
    if (pending !== undefined) {
        return pending.index
    }
    if (!existsSync(path)) {
        throw new AppError('NOT_FOUND', '未找到 index.json')
    }
    const info = statSync(path)
    const cached = indexJsonCache.get(path)
    if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
        return cached.value
    }
    const raw = readJsonWithBackup<Record<string, unknown> | null>(path, null)
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new AppError('BAD_REQUEST', 'index.json 不是合法 JSON')
    }
    if (raw['formatVersion'] !== 1) {
        throw new AppError(
            'BAD_REQUEST',
            `相册格式版本 ${String(raw['formatVersion'])} 不受支持（需要 1）`,
        )
    }
    try {
        const parsed = albumIndexJsonSchema.parse(raw)
        indexJsonCache.set(path, { mtimeMs: info.mtimeMs, size: info.size, value: parsed })
        return parsed
    } catch {
        throw new AppError('BAD_REQUEST', 'index.json 字段非法')
    }
}

/**
 * 原子写入相册设置。
 *
 * @param dataDir 相册数据目录
 * @param index 设置对象
 * @returns 无
 */
export function writeAlbumIndexJson(dataDir: string, index: AlbumIndexJson): void {
    const path = albumIndexJsonPath(dataDir)
    const pending = pendingWrites.get(path)
    if (pending !== undefined) {
        clearTimeout(pending.timer)
        pendingWrites.delete(path)
    }
    writeJsonAtomic(path, index)
    try {
        const info = statSync(path)
        indexJsonCache.set(path, { mtimeMs: info.mtimeMs, size: info.size, value: index })
    } catch {
        indexJsonCache.delete(path)
    }
}

/**
 * 去抖写 index.json：读缓存立即返回新值，磁盘在窗口末尾只写最后一次。
 *
 * 用于自动监听/导入期间频繁变化的计数元数据；用户显式设置仍走立即写入。
 *
 * @param dataDir 相册数据目录
 * @param index 最新完整设置对象
 * @param delayMs 去抖毫秒，默认 250
 * @returns 无
 */
export function scheduleAlbumIndexJsonWrite(
    dataDir: string,
    index: AlbumIndexJson,
    delayMs = coalescedWriteDelayMs,
): void {
    const path = albumIndexJsonPath(dataDir)
    // 先以当前已落盘文件的 stat 建立缓存；随后读取直接命中 pending 分支。
    const existing = pendingWrites.get(path)
    if (existing !== undefined) {
        clearTimeout(existing.timer)
    }
    pendingWrites.delete(path)
    indexJsonCache.set(path, {
        mtimeMs: pendingWrites.get(path)?.index.updatedAt ?? Date.now(),
        size: -1,
        value: index,
    })
    const timer = setTimeout(
        () => {
            const current = pendingWrites.get(path)
            if (current === undefined) {
                return
            }
            pendingWrites.delete(path)
            try {
                writeAlbumIndexJson(current.dataDir, current.index)
            } catch {
                // 写失败时清除缓存，下一次读取回落到磁盘旧值，避免把未落盘值当权威。
                indexJsonCache.delete(path)
            }
        },
        Math.max(0, delayMs),
    )
    timer.unref?.()
    pendingWrites.set(path, { dataDir, index, timer })
}

/**
 * 立即落盘所有待写 index.json，退出前调用。
 *
 * @returns 落盘的相册数
 */
export function flushAlbumIndexJsonWrites(): number {
    let flushed = 0
    for (const [path, pending] of [...pendingWrites]) {
        pendingWrites.delete(path)
        clearTimeout(pending.timer)
        try {
            writeAlbumIndexJson(pending.dataDir, pending.index)
            flushed += 1
        } catch {
            indexJsonCache.delete(path)
        }
    }
    return flushed
}

/**
 * 丢弃某数据目录待落盘的设置写入与读缓存。
 *
 * 用于相册形态转换后移除 `.px`：必须同时取消去抖定时器，避免定时器稍后把
 * 旧相册数据重新写回已删除的目录。
 *
 * @param dataDir 相册数据目录
 * @returns 无
 */
export function discardAlbumIndexJsonState(dataDir: string): void {
    const path = albumIndexJsonPath(dataDir)
    const pending = pendingWrites.get(path)
    if (pending !== undefined) {
        clearTimeout(pending.timer)
        pendingWrites.delete(path)
    }
    indexJsonCache.delete(path)
}

/**
 * 读取、修改并按去抖窗口写回设置；读缓存立即看到最新值。
 *
 * @param dataDir 相册数据目录
 * @param updater 更新函数
 * @param delayMs 去抖毫秒
 * @returns 更新后的设置
 */
export function updateAlbumIndexJsonCoalesced(
    dataDir: string,
    updater: (current: AlbumIndexJson) => AlbumIndexJson,
    delayMs = coalescedWriteDelayMs,
): AlbumIndexJson {
    const current = readAlbumIndexJson(dataDir)
    const next = albumIndexJsonSchema.parse({ ...updater(current), updatedAt: nowSeconds() })
    scheduleAlbumIndexJsonWrite(dataDir, next, delayMs)
    return next
}

/**
 * 读取、修改并写回设置；自动刷新 updatedAt。
 *
 * @param dataDir 相册数据目录
 * @param updater 更新函数
 * @returns 更新后的设置
 */
export function updateAlbumIndexJson(
    dataDir: string,
    updater: (current: AlbumIndexJson) => AlbumIndexJson,
): AlbumIndexJson {
    const current = readAlbumIndexJson(dataDir)
    const next = albumIndexJsonSchema.parse({ ...updater(current), updatedAt: nowSeconds() })
    writeAlbumIndexJson(dataDir, next)
    return next
}
