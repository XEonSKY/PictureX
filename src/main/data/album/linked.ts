import { existsSync, readdirSync, statSync } from 'node:fs'
import { access, readdir as readdirAsync } from 'node:fs/promises'
import { basename, extname, resolve, sep } from 'node:path'
import type { AppDatabase } from '../database'
import { thumbsPrepare } from '../database/thumbs'
import { syncAlbumAssets } from './album-db'
import { createAssetId, formatSeq } from '../id'
import { probeImageSize } from '../import/probe'
import { scanMediaFiles } from '../import/scanner'
import { detectMedia } from '../media/mime'
import { probeVideoFile } from '../media/video/probe'
import { isPathInside } from '../util'
import { toUnixSeconds } from '../util/time'

/**
 * 关联相册（linked album）。
 *
 * 与相册包不同，关联相册**不向用户目录写任何东西**：目录里只有用户自己的媒体文件，
 * 索引与缩略图全部存在本地数据根。文件消失即视为解除关联，目录重建后重新关联。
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

/** 一次「解除失效关联」的结果。 */
export interface LinkedUnlinkResult {
    /** 解除关联的资产数 */
    readonly removed: number
    /** 是否因源目录不可读、为空或超过删除比例而整体跳过本轮 */
    readonly skipped: boolean
    /** 跳过原因；未跳过时省略 */
    readonly reason?: 'unreadable' | 'empty' | 'ratio'
}

/**
 * 单轮扫描允许删除的最大资产比例。
 *
 * 网络盘短暂失效时目录仍然挂载但内容读不到，逐条 `existsSync` 会全部判为消失；
 * 没有比例熔断时，一次抖动就会清空整册资产。
 */
const MAX_REMOVAL_RATIO = 0.3

/** 触发比例熔断所需的最小待删条数，避免小相册的正常删除被误判。 */
const MAX_REMOVAL_MIN_COUNT = 10

/**
 * 判断资产存储键解析后是否落在相册根内且文件存在。
 *
 * 越界存储键按缺失处理，与 ENG-07 的读取守卫保持同一口径；
 * 直接 resolve 会探测到相册根之外的文件，让坏记录被误判为仍存在。
 *
 * @param root 相册根目录
 * @param storageKey 资产存储键
 * @returns 文件存在且位于根内时返回 true
 */
function assetExistsInside(root: string, storageKey: string): boolean {
    const target = resolve(root, storageKey)
    return isPathInside(root, target) && existsSync(target)
}

/**
 * 异步判断资产存储键解析后是否落在相册根内且可访问。
 *
 * @param root 相册根目录
 * @param storageKey 资产存储键
 * @returns 文件可访问且位于根内时返回 true
 */
async function assetAccessibleInside(root: string, storageKey: string): Promise<boolean> {
    const target = resolve(root, storageKey)
    if (!isPathInside(root, target)) {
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
 * 把相对路径规范成存储键：统一用正斜杠，避免 Windows 反斜杠进库。
 *
 * @param relativePath 相对源目录的路径
 * @returns 存储键
 */
export function linkedStorageKey(relativePath: string): string {
    return relativePath.split(sep).join('/')
}

/**
 * 探测媒体宽高；视频优先用 ffprobe，失败时退回 1×1 占位。
 *
 * 宽高必须为正数（资产摘要契约要求），暂时探测不出时先用占位值，
 * 后续分析任务会把真实尺寸写回。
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
        // 用默认 ffprobe 解析：此前误传 ffmpeg 可执行路径，视频尺寸恒落到 1×1 占位。
        const probe = await probeVideoFile(path)
        return {
            width: Math.max(1, probe.width),
            height: Math.max(1, probe.height),
        }
    } catch {
        return { width: 1, height: 1 }
    }
}

/**
 * 扫描源目录并把尚未登记的媒体文件登记为资产（不复制、不改名）。
 *
 * @param options 数据库、相册、源目录与设备
 * @returns 新增与跳过数量
 */
export async function linkFolder(options: {
    /** 应用数据库 */
    readonly database: AppDatabase
    /** 相册 ID */
    readonly albumId: string
    /** 源目录 */
    readonly root: string
    /** 当前设备 ID */
    readonly deviceId: string
    /** 最多登记的文件数 */
    readonly maxFiles?: number
    /** 可注入时钟 */
    readonly now?: () => number
}): Promise<LinkedScanResult> {
    const existingRows = options.database
        .prepare('SELECT storage_key, seq, size FROM assets WHERE album_id = ?')
        .all(options.albumId) as { storage_key: string; seq: number; size: number }[]
    const existing = new Map(existingRows.map((row) => [row.storage_key, row]))
    const maxRow = options.database
        .prepare('SELECT MAX(seq) AS max_seq FROM assets WHERE album_id = ?')
        .get(options.albumId) as { max_seq: number | null } | undefined
    let seq = Math.max(0, maxRow?.max_seq ?? 0)
    const insert = options.database.prepare(
        `INSERT INTO assets (album_id, seq, seq_hex, origin_device, global_id, storage_key,
            filename, ext, mime, kind, size, width, height, sha256, taken_at, added_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`,
    )
    // 文件被外部编辑后，旧缩略图失效，必须一并清掉重新生成。
    const clearThumbs = thumbsPrepare(
        options.database,
        'DELETE FROM thumb_index WHERE album_id = ? AND asset_seq = ?',
    )
    const updateAsset = options.database.prepare(
        `UPDATE assets SET size = ?, width = ?, height = ?, ext = ?, mime = ?, filename = ?,
            phash = NULL
         WHERE album_id = ? AND seq = ?`,
    )
    let added = 0
    let skipped = 0
    let modified = 0
    // 本轮改动的序号：新增或刷新后必须同步进相册 index.db，否则重建/换机后关联态丢失（ENG-03）。
    const changedSeqs: number[] = []
    const now = options.now ?? ((): number => Date.now())
    // 按小批事务落库并让出事件循环：避免每文件自动提交造成大量 WAL 写与长时间阻塞其它 IPC。
    const pendingOps: (() => void)[] = []
    const flushOps = async (): Promise<void> => {
        if (pendingOps.length === 0) {
            return
        }
        const ops = pendingOps.splice(0)
        options.database.transaction(() => {
            for (const op of ops) {
                op()
            }
        })
        await new Promise<void>((resolve) => {
            setImmediate(resolve)
        })
    }
    // 每批最多 32 个条目并行探测：首次关联含大量图片 EXIF/视频 ffprobe 时不再逐文件串行等待。
    const probeConcurrency = 32
    const scanOptions: { maxFiles?: number } =
        options.maxFiles === undefined ? {} : { maxFiles: options.maxFiles }
    const iterator = scanMediaFiles(options.root, scanOptions)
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
        const planned = entries.map((entry) => {
            const storageKey = linkedStorageKey(entry.relativePath)
            const current = existing.get(storageKey)
            const unchanged = current !== undefined && current.size === entry.size
            return { entry, storageKey, current, unchanged }
        })
        const probes = await Promise.all(
            planned.map((item) =>
                item.unchanged
                    ? Promise.resolve(null)
                    : probeSize(item.entry.path, item.entry.kind),
            ),
        )
        for (let index = 0; index < planned.length; index += 1) {
            const { entry, storageKey, current, unchanged } = planned[index]!
            if (unchanged) {
                skipped += 1
                continue
            }
            const size = probes[index]!
            if (current) {
                const targetSeq = current.seq
                pendingOps.push(() => {
                    updateAsset.run(
                        entry.size,
                        size.width,
                        size.height,
                        entry.ext,
                        entry.mime,
                        basename(entry.path),
                        options.albumId,
                        targetSeq,
                    )
                    clearThumbs.run(options.albumId, targetSeq)
                })
                current.size = entry.size
                changedSeqs.push(targetSeq)
                modified += 1
            } else {
                seq += 1
                const nextSeq = seq
                const seqHex = formatSeq(nextSeq)
                const baseline = toUnixSeconds(now())
                pendingOps.push(() => {
                    insert.run(
                        options.albumId,
                        nextSeq,
                        seqHex,
                        options.deviceId,
                        createAssetId(options.deviceId, options.albumId, nextSeq),
                        storageKey,
                        basename(entry.path),
                        entry.ext,
                        entry.mime,
                        entry.kind,
                        entry.size,
                        size.width,
                        size.height,
                        baseline,
                    )
                })
                existing.set(storageKey, {
                    storage_key: storageKey,
                    seq: nextSeq,
                    size: entry.size,
                })
                changedSeqs.push(nextSeq)
                added += 1
            }
            if (pendingOps.length >= 200) {
                await flushOps()
            }
        }
    }
    await flushOps()
    // 整批同步一次：把新增/刷新的关联资产写进相册 index.db。
    syncAlbumAssets(options.database, options.albumId, changedSeqs)
    return { added, skipped, modified }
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
    readonly albumId: string
    /** 源目录 */
    readonly root: string
    /** 当前设备 ID */
    readonly deviceId: string
    /** 文件绝对路径 */
    readonly filePath: string
    /** 可注入时钟 */
    readonly now?: () => number
}): Promise<{ seq: number; created: boolean }> {
    const absolute = resolve(options.filePath)
    const rootPath = options.root.trim()
    // 根目录为空表示散装媒体：存储键直接是绝对路径，记录可以来自任意目录。
    let storageKey: string
    if (rootPath === '') {
        storageKey = linkedStorageKey(absolute)
    } else {
        const base = resolve(rootPath)
        // 有根目录时文件必须位于根内：否则切片会生成以 .. 开头的越界存储键。
        if (absolute !== base && !absolute.startsWith(`${base}${sep}`)) {
            throw new Error('文件不在相册目录内')
        }
        storageKey = linkedStorageKey(absolute.slice(base.length).replace(/^[\\/]+/, ''))
    }
    const row = options.database
        .prepare('SELECT seq FROM assets WHERE album_id = ? AND storage_key = ?')
        .get(options.albumId, storageKey) as { seq: number } | undefined
    if (row) {
        // 之前被移入回收站的记录重新关联回来，避免重复登记同一路径。
        options.database
            .prepare('UPDATE assets SET deleted_at = NULL WHERE album_id = ? AND seq = ?')
            .run(options.albumId, row.seq)
        syncAlbumAssets(options.database, options.albumId, [row.seq])
        return { seq: row.seq, created: false }
    }
    const media = await probeLinkedFile(absolute)
    if (!media) {
        throw new Error('不是受支持的媒体文件')
    }
    const maxRow = options.database
        .prepare('SELECT MAX(seq) AS max_seq FROM assets WHERE album_id = ?')
        .get(options.albumId) as { max_seq: number | null } | undefined
    const seq = Math.max(0, maxRow?.max_seq ?? 0) + 1
    const seqHex = formatSeq(seq)
    const now = options.now ?? ((): number => Date.now())
    options.database
        .prepare(
            `INSERT INTO assets (album_id, seq, seq_hex, origin_device, global_id, storage_key,
                filename, ext, mime, kind, size, width, height, sha256, taken_at, added_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`,
        )
        .run(
            options.albumId,
            seq,
            seqHex,
            options.deviceId,
            createAssetId(options.deviceId, options.albumId, seq),
            storageKey,
            basename(absolute),
            media.ext,
            media.mime,
            media.kind,
            media.size,
            media.width,
            media.height,
            toUnixSeconds(now()),
        )
    syncAlbumAssets(options.database, options.albumId, [seq])
    return { seq, created: true }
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
 * 批量硬删除失效关联并广播事件。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param seqs 待删资产序号
 * @returns 删除数量
 */
function applyMissingRemoval(
    database: AppDatabase,
    albumId: string,
    seqs: readonly number[],
): number {
    if (seqs.length === 0) {
        return 0
    }
    // transaction 回调是同步立即执行的，返回值就是回调结果，不需要再调用一次。
    // 注意：解绑同时会清理 ATTACH 的 thumbs 索引，WAL 主库下跨库提交无原子性保证；
    // 崩溃残留的索引死条目由缩略图完整性扫描（ensureThumbPackIndex）自愈（ENG-23）。
    database.transaction((): void => {
        for (const seq of seqs) {
            unbindAsset(database, albumId, seq)
        }
    })
    // 硬删除只在 app.db 移除行后，index.db 仍留有旧行；这里统一同步，写库侧会删除对应行（ENG-03）。
    syncAlbumAssets(database, albumId, [...seqs])
    return seqs.length
}

/**
 * 解除所有已消失文件的关联（硬删除记录，不碰用户目录）。
 *
 * 源目录不可读、为空，或单轮待删条数超过阈值时整体跳过：这些情况多半是网络盘、
 * 移动硬盘或加密盘暂时失效，而不是用户真的删了文件。
 *
 * 仅供测试与纯同步场景使用；路由与后台扫描统一走 {@link unlinkMissingAssetsAsync}，
 * 避免逐行同步文件探测阻塞引擎事件循环。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param root 源目录
 * @param options force 为真时跳过比例熔断，仅用于用户显式确认的操作
 * @returns 解除关联的资产数与是否跳过本轮
 */
export function unlinkMissingAssets(
    database: AppDatabase,
    albumId: string,
    root: string,
    options: { readonly force?: boolean } = {},
): LinkedUnlinkResult {
    const rows = database
        .prepare(
            `SELECT seq, storage_key FROM assets
             WHERE album_id = ? AND deleted_at IS NULL`,
        )
        .all(albumId) as { seq: number; storage_key: string }[]
    if (rows.length === 0) {
        return { removed: 0, skipped: false }
    }
    let entries: string[]
    try {
        entries = readdirSync(root)
    } catch {
        return { removed: 0, skipped: true, reason: 'unreadable' }
    }
    if (entries.length === 0) {
        // 空目录与挂载点失效无法区分：按跳过处理，等用户显式确认或文件恢复。
        return { removed: 0, skipped: true, reason: 'empty' }
    }
    const missing = rows.filter((row) => !assetExistsInside(root, row.storage_key))
    if (shouldSkipRemoval(rows.length, missing.length, options.force)) {
        return { removed: 0, skipped: true, reason: 'ratio' }
    }
    return {
        removed: applyMissingRemoval(
            database,
            albumId,
            missing.map((row) => row.seq),
        ),
        skipped: false,
    }
}

/**
 * 让出一次事件循环。
 *
 * @returns 让出完成后兑现
 */
function yieldToEventLoop(): Promise<void> {
    return new Promise((resolve) => {
        setTimeout(resolve, 0)
    })
}

/**
 * 分块解除已消失文件的关联，适合启动/后台扫描。
 *
 * 与同步版本的判定完全一致，只是探测以固定并发批次（`access` 并行）执行并让出事件循环：
 * 几万张图的关联相册不会在扫描期间把引擎的其它请求全部堵住。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param root 源目录
 * @param options force 为真时跳过比例熔断
 * @returns 解除关联的资产数与是否跳过本轮
 */
export async function unlinkMissingAssetsAsync(
    database: AppDatabase,
    albumId: string,
    root: string,
    options: { readonly force?: boolean } = {},
): Promise<LinkedUnlinkResult> {
    // 先把整个扫描推到下一帧：调用方（图库首屏）拿回响应之前一行都不查。
    await yieldToEventLoop()
    const rows = database
        .prepare(
            `SELECT seq, storage_key FROM assets
             WHERE album_id = ? AND deleted_at IS NULL`,
        )
        .all(albumId) as { seq: number; storage_key: string }[]
    if (rows.length === 0) {
        return { removed: 0, skipped: false }
    }
    let entries: string[]
    try {
        entries = await readdirAsync(root)
    } catch {
        return { removed: 0, skipped: true, reason: 'unreadable' }
    }
    if (entries.length === 0) {
        // 空目录与挂载点失效无法区分：按跳过处理，等用户显式确认或文件恢复。
        return { removed: 0, skipped: true, reason: 'empty' }
    }
    const missing: number[] = []
    // 每批并行探测 64 个路径：比逐行串行快一个数量级，又不会瞬间发起上万次系统调用。
    const probeBatch = 64
    for (let start = 0; start < rows.length; start += probeBatch) {
        const batch = rows.slice(start, start + probeBatch)
        const results = await Promise.all(
            batch.map(async (row) =>
                (await assetAccessibleInside(root, row.storage_key)) ? null : row.seq,
            ),
        )
        for (const seq of results) {
            if (seq !== null) {
                missing.push(seq)
            }
        }
        // 批间让出：后台扫描不应长时间独占事件循环。
        await yieldToEventLoop()
    }
    if (shouldSkipRemoval(rows.length, missing.length, options.force)) {
        return { removed: 0, skipped: true, reason: 'ratio' }
    }
    return { removed: applyMissingRemoval(database, albumId, missing), skipped: false }
}

/**
 * 资产硬删除需要一并清空的关联表；全库没有外键，漏表就会留下永久孤儿行。
 *
 * 模块自有表（如 Pixiv 关联）由模块订阅 `album.unlinked` / `album.deleted` 自行清理。
 */
const assetLinkTables = ['asset_tags'] as const

/**
 * 硬删除一条资产记录并清空它的全部关联行。
 *
 * 计数表由 `asset_tags` 的删除触发器维护：被删资产仍是活动状态，所以这次删除要正常扣减。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param seq 资产序号
 * @returns 无
 */
export function unbindAsset(database: AppDatabase, albumId: string, seq: number): void {
    thumbsPrepare(database, 'DELETE FROM thumb_index WHERE album_id = ? AND asset_seq = ?').run(
        albumId,
        seq,
    )
    for (const table of assetLinkTables) {
        database
            .prepare(`DELETE FROM ${table} WHERE album_id = ? AND asset_seq = ?`)
            .run(albumId, seq)
    }
    database.prepare('DELETE FROM assets WHERE album_id = ? AND seq = ?').run(albumId, seq)
}
