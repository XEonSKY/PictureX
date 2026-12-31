import { existsSync, readdirSync, statSync } from 'node:fs'
import { access, readdir as readdirAsync, stat as statAsync } from 'node:fs/promises'
import { dirname, extname, isAbsolute, join, resolve, sep } from 'node:path'
import type { AppDatabase } from '../database'
import { openAlbumStore, type AlbumStore } from './album-store'
import { probeFileMetadata, probeImageSize } from '../import/probe'
import { scanMediaFiles } from '../import/scanner'
import { detectMedia } from '../media/mime'
import { probeVideoFile } from '../media/video/probe'
import { isPathInside } from '../util'
import { nowSeconds } from '../util/time'
import { hashFile } from '../import/hash'
import { clearThumbsForAsset } from '../media/thumbs/cache'
import { yieldToEventLoop } from '../util/async'

/**
 * 关联相册（link）：数据落数据根 `link.db`，不向用户目录写任何东西。
 */

/** 一次关联扫描的结果。 */
export interface LinkedScanResult {
    /** 新登记的资产数 */
    readonly added: number
    /** 已登记且文件大小未变的文件数 */
    readonly skipped: number
    /** 文件大小变化、已刷新记录的资产数 */
    readonly modified: number
}

/** 增量路径同步结果。 */
export interface LinkedPathSyncResult extends LinkedScanResult {
    /** 已从相册移除的资产数 */
    readonly removed: number
    /** 本次新增或修改的存储键，供自动监听增量登记 Pixiv 缺失作品 */
    readonly changedStorageKeys: readonly string[]
}

/** 一次「解除失效关联」的结果。 */
export interface LinkedUnlinkResult {
    /** 解除关联的资产数 */
    readonly removed: number
    /** 是否因源目录不可读、为空或超过删除比例而整体跳过本轮 */
    readonly skipped: boolean
    /** 跳过原因；未跳过时省略 */
    readonly reason?: 'unreadable' | 'empty' | 'ratio'
}

const MAX_REMOVAL_RATIO = 0.3
const MAX_REMOVAL_MIN_COUNT = 10
const IGNORED_LINK_KEYS_PREFIX = 'link_ignored:'

/**
 * 读取用户从关联相册手动删除、禁止自动监听重新登记的存储键。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @returns 被忽略的存储键集合
 */
export function readIgnoredLinkedKeys(database: AppDatabase, albumId: number): Set<string> {
    const row = database
        .prepare('SELECT value FROM kv WHERE key = ?')
        .get(`${IGNORED_LINK_KEYS_PREFIX}${String(albumId)}`) as { value: string } | undefined
    if (!row) {
        return new Set()
    }
    try {
        const parsed = JSON.parse(row.value) as unknown
        return new Set(
            Array.isArray(parsed)
                ? parsed.filter((value): value is string => typeof value === 'string')
                : [],
        )
    } catch {
        return new Set()
    }
}

/**
 * 记录手动删除的关联资产存储键，自动监听不再把源目录里的同一文件加回。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param storageKeys 存储键列表
 * @returns 无
 */
export function addIgnoredLinkedKeys(
    database: AppDatabase,
    albumId: number,
    storageKeys: readonly string[],
): void {
    if (storageKeys.length === 0) {
        return
    }
    const ignored = readIgnoredLinkedKeys(database, albumId)
    for (const key of storageKeys) {
        ignored.add(key)
    }
    database
        .prepare('INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)')
        .run(`${IGNORED_LINK_KEYS_PREFIX}${String(albumId)}`, JSON.stringify([...ignored]))
}

/**
 * 清除关联相册的自动重新登记忽略表，供用户显式重新扫描时使用。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @returns 无
 */
export function clearIgnoredLinkedKeys(database: AppDatabase, albumId: number): void {
    database
        .prepare('DELETE FROM kv WHERE key = ?')
        .run(`${IGNORED_LINK_KEYS_PREFIX}${String(albumId)}`)
}

/**
 * 判断资产存储键解析后是否落在相册根内且文件存在；绝对路径按原路径判断。
 *
 * @param root 相册根目录
 * @param storageKey 资产存储键
 * @returns 文件存在且位于根内时返回 true
 */
function assetExistsInside(root: string, storageKey: string): boolean {
    if (isAbsolute(storageKey)) {
        return existsSync(storageKey)
    }
    const target = resolve(root, storageKey)
    return isPathInside(root, target) && existsSync(target)
}

/**
 * 异步判断资产存储键解析后是否落在相册根内且可访问。
 *
 * @param root 相册根目录
 * @param storageKey 资产存储键
 * @returns 文件可访问且在根内时为 true
 */
async function assetAccessibleInside(root: string, storageKey: string): Promise<boolean> {
    const target = isAbsolute(storageKey) ? storageKey : resolve(root, storageKey)
    if (!isAbsolute(storageKey) && !isPathInside(root, target)) {
        return false
    }
    try {
        await access(target)
        return true
    } catch {
        return false
    }
}

/**
 * 关联相册的媒体根目录就是源目录本身。
 *
 * @param root 关联的源目录
 * @returns 媒体根绝对路径
 */
export function linkedMediaRoot(root: string): string {
    return resolve(root)
}

/**
 * 把相对路径规范成存储键：统一用正斜杠。
 *
 * @param relativePath 相对路径
 * @returns 存储键
 */
export function linkedStorageKey(relativePath: string): string {
    return relativePath.split(sep).join('/')
}

/**
 * 探测媒体宽高；失败时退回 1×1 占位。
 *
 * @param path 文件绝对路径
 * @param kind 媒体类型
 * @returns 宽高
 */
async function probeSize(
    path: string,
    kind: 'image' | 'video',
): Promise<{ width: number; height: number }> {
    if (kind === 'image') {
        const size = await probeImageSize(path)
        return size && size.width > 0 && size.height > 0 ? size : { width: 1, height: 1 }
    }
    try {
        const probe = await probeVideoFile(path)
        return { width: Math.max(1, probe.width), height: Math.max(1, probe.height) }
    } catch {
        return { width: 1, height: 1 }
    }
}

/**
 * 探测待登记文件的拍摄时间与元数据。
 *
 * 图片读取 EXIF 头部；视频没有 EXIF，直接写入已探测标记，避免后台分析反复回填。
 *
 * @param path 文件绝对路径
 * @param kind 媒体类型
 * @returns Unix 秒拍摄时间与 `meta_json` 文本
 */
async function probeLinkedMetadata(
    path: string,
    kind: 'image' | 'video',
): Promise<{ takenAt: number | null; metaJson: string }> {
    if (kind !== 'image') {
        return { takenAt: null, metaJson: JSON.stringify({ _probed: true }) }
    }
    try {
        const probed = await probeFileMetadata(path)
        return {
            takenAt:
                probed.takenAt === null || probed.takenAt <= 0
                    ? null
                    : Math.floor(probed.takenAt / 1000),
            metaJson: JSON.stringify(probed.meta),
        }
    } catch {
        return { takenAt: null, metaJson: '{}' }
    }
}

/**
 * 扫描源目录并把尚未登记的媒体文件登记为资产（不复制、不改名）。
 *
 * @param options 数据库、相册、源目录与时钟
 * @returns 新增与跳过数量
 */
export async function linkFolder(options: {
    /** 应用数据库 */
    readonly database: AppDatabase
    /** 相册 ID */
    readonly albumId: number
    /** 源目录 */
    readonly root: string
    /** 最多登记的文件数 */
    readonly maxFiles?: number
    /** 是否为新登记或内容变化的文件计算 SHA-256（自有相册去重需要） */
    readonly computeSha256?: boolean
    /** 手动删除后不自动重新登记的存储键 */
    readonly ignoredStorageKeys?: ReadonlySet<string>
}): Promise<LinkedScanResult> {
    const store = openAlbumStore(options.database, options.albumId)
    const existingRows = store.listFiles({ includeDeleted: false })
    const existing = new Map(existingRows.map((row) => [row.storage_key, row]))
    let nextId = store.nextFileId()
    let added = 0
    let skipped = 0
    let modified = 0
    const pending: (() => void)[] = []
    const flush = async (): Promise<void> => {
        if (pending.length === 0) {
            return
        }
        const ops = pending.splice(0)
        store.transaction(() => {
            for (const op of ops) {
                op()
            }
        })
        await new Promise<void>((resolvePromise) => {
            setImmediate(resolvePromise)
        })
    }
    const probeConcurrency = 32
    const iterator = scanMediaFiles(
        options.root,
        options.maxFiles === undefined ? {} : { maxFiles: options.maxFiles },
    )
    for (;;) {
        const entries: Awaited<ReturnType<typeof iterator.next>>['value'][] = []
        for (let index = 0; index < probeConcurrency; index += 1) {
            const next = await iterator.next()
            if (next.done) {
                break
            }
            entries.push(next.value)
        }
        if (entries.length === 0) {
            break
        }
        let planned = entries.map((entry) => {
            const storageKey = linkedStorageKey(entry.relativePath)
            const current = existing.get(storageKey)
            return {
                entry,
                storageKey,
                current,
                unchanged: current !== undefined && current.size === entry.size,
            }
        })
        const ignored = options.ignoredStorageKeys ?? new Set<string>()
        const beforeSkip = planned.length
        planned = planned.filter(
            (item) => !(item.current === undefined && ignored.has(item.storageKey)),
        )
        skipped += beforeSkip - planned.length
        const probes = await Promise.all(
            planned.map(async (item) => {
                if (item.unchanged) {
                    return null
                }
                if (item.entry.kind === 'video') {
                    return {
                        size: null,
                        metadata: await probeLinkedMetadata(item.entry.path, 'video'),
                    }
                }
                const [size, metadata] = await Promise.all([
                    probeSize(item.entry.path, item.entry.kind),
                    probeLinkedMetadata(item.entry.path, 'image'),
                ])
                return { size, metadata }
            }),
        )
        const hashes = await Promise.all(
            planned.map(async (item) => {
                if (item.unchanged || options.computeSha256 !== true) {
                    return null
                }
                try {
                    return await hashFile(item.entry.path)
                } catch {
                    return null
                }
            }),
        )
        for (let index = 0; index < planned.length; index += 1) {
            const item = planned[index]!
            const { entry, storageKey, current, unchanged } = item
            if (unchanged) {
                skipped += 1
                continue
            }
            // 图片在入库前探测真实宽高；视频仍交给后台分析，探测失败或文件不可读时
            // 退回 1×1 占位，避免瀑布流把整页占位排成等宽方块。
            const probe = probes[index]
            const size = probe?.size ?? { width: 1, height: 1 }
            const metadata = probe?.metadata ?? { takenAt: null, metaJson: '{}' }
            if (current) {
                pending.push(() => {
                    store.updateFile(current.file_id, {
                        size: entry.size,
                        mime: entry.mime,
                        kind: entry.kind,
                    })
                    store.updateFileExt(current.file_id, {
                        width: size.width,
                        height: size.height,
                        phash: null,
                        duration_ms: null,
                        sha256: hashes[index] ?? null,
                        taken_at: metadata.takenAt,
                        meta_json: metadata.metaJson,
                    })
                    clearThumbsForAsset(
                        join(dirname(options.database.path), 'cache'),
                        options.albumId,
                        current.file_id,
                    )
                })
                current.size = entry.size
                modified += 1
            } else {
                const fileId = nextId
                nextId += 1
                const baseline = nowSeconds()
                pending.push(() => {
                    store.insertFile({
                        file_id: fileId,
                        storage_key: storageKey,
                        mime: entry.mime,
                        kind: entry.kind,
                        size: entry.size,
                        added_at: baseline,
                        width: size.width,
                        height: size.height,
                        taken_at: metadata.takenAt,
                        meta_json: metadata.metaJson,
                        ...(hashes[index] === null ? {} : { sha256: hashes[index] }),
                    })
                })
                added += 1
            }
            if (pending.length >= 200) {
                await flush()
            }
        }
    }
    await flush()
    return { added, skipped, modified }
}

/**
 * 增量同步监听事件中的少量相对路径。
 *
 * 自动监听不再因为一个文件变动就重扫整册；每个路径只做一次 stat，
 * 变更计划先在内存中收集，随后放入单个事务所写，文件/哈希探测均在事务外。
 *
 * @param options 数据库、相册、源根目录、相对路径集合与去重/忽略选项
 * @returns 增量新增、修改、移除、跳过数量及变更键
 */
export async function syncAlbumPaths(options: {
    /** 应用数据库 */
    readonly database: AppDatabase
    /** 相册 ID */
    readonly albumId: number
    /** 源目录 */
    readonly root: string
    /** 监听到的相对路径（也兼容绝对路径） */
    readonly relativePaths: Iterable<string>
    /** 是否计算 SHA-256 */
    readonly computeSha256?: boolean
    /** 手动删除后不再自动登记的存储键 */
    readonly ignoredStorageKeys?: ReadonlySet<string>
}): Promise<LinkedPathSyncResult> {
    const store = openAlbumStore(options.database, options.albumId)
    const root = resolve(options.root)
    const ignored = options.ignoredStorageKeys ?? new Set<string>()
    type Planned =
        | {
              readonly kind: 'insert'
              readonly fileId: number
              readonly storageKey: string
              readonly mime: string
              readonly mediaKind: 'image' | 'video'
              readonly size: number
              readonly width: number
              readonly height: number
              readonly sha256: string | null
              readonly takenAt: number | null
              readonly metaJson: string
          }
        | {
              readonly kind: 'update'
              readonly fileId: number
              readonly storageKey: string
              readonly mime: string
              readonly mediaKind: 'image' | 'video'
              readonly size: number
              readonly width: number
              readonly height: number
              readonly sha256: string | null
              readonly takenAt: number | null
              readonly metaJson: string
          }
        | { readonly kind: 'remove'; readonly fileId: number }
    const plans: Planned[] = []
    const changedStorageKeys: string[] = []
    let added = 0
    let modified = 0
    let removed = 0
    let skipped = 0
    let nextId = store.nextFileId()
    const seen = new Set<string>()
    for (const rawPath of options.relativePaths) {
        const cleaned = rawPath.replaceAll('\\', '/')
        if (cleaned === '' || seen.has(cleaned)) {
            continue
        }
        seen.add(cleaned)
        const absolute = isAbsolute(rawPath) ? resolve(rawPath) : resolve(root, rawPath)
        if (absolute !== root && !absolute.startsWith(`${root}${sep}`)) {
            continue
        }
        const storageKey = linkedStorageKey(absolute.slice(root.length).replace(/^[\\/]+/, ''))
        const current = store.findFileByStorageKey(storageKey)
        let info: Awaited<ReturnType<typeof statAsync>>
        try {
            info = await statAsync(absolute)
        } catch {
            if (current && current.deleted_at === null) {
                plans.push({ kind: 'remove', fileId: current.file_id })
                removed += 1
            }
            continue
        }
        if (!info.isFile()) {
            continue
        }
        const media = detectMedia(extname(absolute).slice(1).toLowerCase())
        if (!media) {
            continue
        }
        const active = current?.deleted_at === null ? current : undefined
        if (active && active.size === info.size) {
            skipped += 1
            continue
        }
        if (!active && ignored.has(storageKey)) {
            skipped += 1
            continue
        }
        let sha256: string | null = null
        if (options.computeSha256 === true) {
            try {
                sha256 = await hashFile(absolute)
            } catch {
                sha256 = null
            }
        }
        const size = await probeSize(absolute, media.kind)
        const metadata = await probeLinkedMetadata(absolute, media.kind)
        const base = {
            storageKey,
            mime: media.mime,
            mediaKind: media.kind,
            size: info.size,
            width: size.width,
            height: size.height,
            sha256,
            takenAt: metadata.takenAt,
            metaJson: metadata.metaJson,
        }
        if (current) {
            plans.push({ kind: 'update', fileId: current.file_id, ...base })
            modified += 1
        } else {
            const fileId = nextId
            nextId += 1
            plans.push({ kind: 'insert', fileId, ...base })
            added += 1
        }
        changedStorageKeys.push(storageKey)
    }
    if (plans.length > 0) {
        store.transaction(() => {
            for (const plan of plans) {
                if (plan.kind === 'remove') {
                    store.deleteFile(plan.fileId)
                } else if (plan.kind === 'update') {
                    store.updateFile(plan.fileId, {
                        size: plan.size,
                        mime: plan.mime,
                        kind: plan.mediaKind,
                        deleted_at: null,
                    })
                    store.updateFileExt(plan.fileId, {
                        width: plan.width,
                        height: plan.height,
                        phash: null,
                        duration_ms: null,
                        sha256: plan.sha256,
                        taken_at: plan.takenAt,
                        meta_json: plan.metaJson,
                    })
                } else {
                    store.insertFile({
                        file_id: plan.fileId,
                        storage_key: plan.storageKey,
                        mime: plan.mime,
                        kind: plan.mediaKind,
                        size: plan.size,
                        added_at: nowSeconds(),
                        width: plan.width,
                        height: plan.height,
                        taken_at: plan.takenAt,
                        meta_json: plan.metaJson,
                        ...(plan.sha256 === null ? {} : { sha256: plan.sha256 }),
                    })
                }
            }
        })
    }
    const cacheRoot = join(dirname(options.database.path), 'cache')
    for (const plan of plans) {
        if (plan.kind === 'update') {
            clearThumbsForAsset(cacheRoot, options.albumId, plan.fileId)
        }
    }
    return { added, skipped, modified, removed, changedStorageKeys }
}

/**
 * 探测单个文件的媒体信息。
 *
 * @param path 文件绝对路径
 * @returns 媒体信息；不支持或不可读时为 null
 */
async function probeLinkedFile(path: string): Promise<{
    ext: string
    mime: string
    kind: 'image' | 'video'
    size: number
    width: number
    height: number
} | null> {
    const stat = (() => {
        try {
            return statSync(path)
        } catch {
            return null
        }
    })()
    if (!stat || !stat.isFile()) {
        return null
    }
    const ext = extname(path).slice(1).toLowerCase()
    const media = detectMedia(ext)
    if (!media) {
        return null
    }
    const size = await probeSize(path, media.kind)
    return {
        ext,
        mime: media.mime,
        kind: media.kind,
        size: stat.size,
        width: size.width,
        height: size.height,
    }
}

/**
 * 登记单个外部文件。
 *
 * @param options 数据库、相册、源目录与文件绝对路径
 * @returns 序号与是否新建
 */
export async function linkSingleFile(options: {
    /** 应用数据库 */
    readonly database: AppDatabase
    /** 相册 ID */
    readonly albumId: number
    /** 源目录；空串表示散装媒体 */
    readonly root: string
    /** 文件绝对路径 */
    readonly filePath: string
}): Promise<{ seq: number; created: boolean }> {
    const store = openAlbumStore(options.database, options.albumId)
    const absolute = resolve(options.filePath)
    const rootPath = options.root.trim()
    let storageKey: string
    if (rootPath === '') {
        storageKey = linkedStorageKey(absolute)
    } else {
        const base = resolve(rootPath)
        if (absolute !== base && !absolute.startsWith(`${base}${sep}`)) {
            throw new Error('文件不在相册目录内')
        }
        storageKey = linkedStorageKey(absolute.slice(base.length).replace(/^[\\/]+/, ''))
    }
    const row = store.findFileByStorageKey(storageKey)
    if (row) {
        if (row.deleted_at !== null) {
            store.updateFile(row.file_id, { deleted_at: null })
        }
        return { seq: row.file_id, created: false }
    }
    const media = await probeLinkedFile(absolute)
    if (!media) {
        throw new Error('不是受支持的媒体文件')
    }
    const fileId = store.nextFileId()
    const metadata = await probeLinkedMetadata(absolute, media.kind)
    store.insertFile({
        file_id: fileId,
        storage_key: storageKey,
        mime: media.mime,
        kind: media.kind,
        size: media.size,
        added_at: nowSeconds(),
        width: media.width,
        height: media.height,
        taken_at: metadata.takenAt,
        meta_json: metadata.metaJson,
    })
    return { seq: fileId, created: true }
}

/**
 * 判断本轮是否因删除比例过大而熔断。
 *
 * @param total 当前有效资产数
 * @param missing 待删资产数
 * @param force 是否跳过熔断
 * @returns 需要整体跳过时为 true
 */
function shouldSkipRemoval(total: number, missing: number, force: boolean | undefined): boolean {
    return force !== true && missing >= MAX_REMOVAL_MIN_COUNT && missing > total * MAX_REMOVAL_RATIO
}

/**
 * 批量硬删除失效关联。
 *
 * @param store 相册库
 * @param fileIds 待删资产序号
 * @returns 删除数量
 */
function applyMissingRemoval(store: AlbumStore, fileIds: readonly number[]): number {
    if (fileIds.length === 0) {
        return 0
    }
    store.transaction(() => {
        for (const fileId of fileIds) {
            store.deleteFile(fileId)
        }
    })
    return fileIds.length
}

/**
 * 解除所有已消失文件的关联（同步版本，供测试使用）。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param root 源目录
 * @param options force 为真时跳过比例熔断
 * @returns 解除关联的资产数与是否跳过本轮
 */
/**
 * 公开接口。
 * @public
 */
export function unlinkMissingAssets(
    database: AppDatabase,
    albumId: number,
    root: string,
    options: { readonly force?: boolean } = {},
): LinkedUnlinkResult {
    const store = openAlbumStore(database, albumId)
    const rows = store.listFiles({ includeDeleted: false })
    if (rows.length === 0) {
        return { removed: 0, skipped: false }
    }
    if (!root.startsWith('px-loose://')) {
        let entries: string[]
        try {
            entries = readdirSync(root)
        } catch {
            return { removed: 0, skipped: true, reason: 'unreadable' }
        }
        if (entries.length === 0) {
            return { removed: 0, skipped: true, reason: 'empty' }
        }
    }
    const missing = rows.filter((row) => !assetExistsInside(root, row.storage_key))
    if (shouldSkipRemoval(rows.length, missing.length, options.force)) {
        return { removed: 0, skipped: true, reason: 'ratio' }
    }
    return {
        removed: applyMissingRemoval(
            store,
            missing.map((row) => row.file_id),
        ),
        skipped: false,
    }
}

/**
 * 分块解除已消失文件的关联，适合启动/后台扫描。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param root 源目录
 * @param options force 为真时跳过比例熔断
 * @returns 解除关联的资产数与是否跳过本轮
 */
export async function unlinkMissingAssetsAsync(
    database: AppDatabase,
    albumId: number,
    root: string,
    options: { readonly force?: boolean } = {},
): Promise<LinkedUnlinkResult> {
    await yieldToEventLoop()
    const store = openAlbumStore(database, albumId)
    const rows = store.listFiles({ includeDeleted: false })
    if (rows.length === 0) {
        return { removed: 0, skipped: false }
    }
    if (!root.startsWith('px-loose://')) {
        let entries: string[]
        try {
            entries = await readdirAsync(root)
        } catch {
            return { removed: 0, skipped: true, reason: 'unreadable' }
        }
        if (entries.length === 0) {
            return { removed: 0, skipped: true, reason: 'empty' }
        }
    }
    const missing: number[] = []
    const probeBatch = 64
    for (let start = 0; start < rows.length; start += probeBatch) {
        const batch = rows.slice(start, start + probeBatch)
        const results = await Promise.all(
            batch.map(async (row) =>
                (await assetAccessibleInside(root, row.storage_key)) ? null : row.file_id,
            ),
        )
        for (const fileId of results) {
            if (fileId !== null) {
                missing.push(fileId)
            }
        }
        await yieldToEventLoop()
    }
    if (shouldSkipRemoval(rows.length, missing.length, options.force)) {
        return { removed: 0, skipped: true, reason: 'ratio' }
    }
    return { removed: applyMissingRemoval(store, missing), skipped: false }
}

/**
 * 硬删除一条资产记录及其全部关联行。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param seq 资产序号
 * @returns 无
 */
export function unbindAsset(database: AppDatabase, albumId: number, seq: number): void {
    openAlbumStore(database, albumId).deleteFile(seq)
}
