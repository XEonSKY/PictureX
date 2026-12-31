import { existsSync } from 'node:fs'
import { readdir, rm, stat, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import type { ClearCacheResult, ClearCacheScope, StorageInfo } from '../../renderer/contracts'
import type { AppDatabase } from '../data/database'
import { openThumbsCacheDatabase } from '../data/database/thumbs'
import { invalidateFdPool } from '../data/io/fd-pool'
import { invalidateThumbIndex } from '../data/media/thumbs/thumb-index'
import { resetThumbAccesses } from '../data/media/thumbs/access-lru'
import { invalidateThumbBytes } from '../data/media/thumbs/byte-lru'
import { DATA_LAYOUT_DIRS, THUMB_PACKS_RELATIVE_DIR } from '../data/util/data-layout'

/** 缩略图 pack 文件名模式：`<size>px.<part>.pack`。 */
const packNamePattern = /^\d+px\.\d+\.pack$/

/** 目录统计缓存有效期。 */
const cacheTtlMs = 30_000

/** 目录统计缓存，避免设置页反复递归遍历。 */
let cached: { dataDir: string; at: number; value: StorageInfo } | null = null

/** 并发请求共享同一次统计；按数据目录隔离。 */
const pendingScans = new Map<string, Promise<StorageInfo>>()

/** 清缓存代次：清空后旧扫描完成也不得回填缓存。 */
const scanGenerations = new Map<string, number>()

/** 当前扫描代次。 */
function generationOf(dataDir: string): number {
    return scanGenerations.get(dataDir) ?? 0
}

/**
 * 递归统计目录占用。
 *
 * 全程异步遍历，避免大缓存目录阻塞引擎事件循环。
 *
 * @param path 目录路径
 * @returns 字节数；目录不存在返回 0
 */
async function directoryBytes(path: string): Promise<number> {
    if (!existsSync(path)) {
        return 0
    }
    let total = 0
    let entries
    try {
        entries = await readdir(path, { withFileTypes: true })
    } catch {
        return 0
    }
    for (const entry of entries) {
        const child = join(path, entry.name)
        try {
            total += entry.isDirectory() ? await directoryBytes(child) : (await stat(child)).size
        } catch {
            // 单条读取失败时跳过，避免统计中断
        }
    }
    return total
}

/**
 * 读取缩略图缓存占用。
 *
 * @param dataDir 数据目录
 * @returns 字节数
 */
function thumbBytesOf(dataDir: string): Promise<number> {
    return directoryBytes(join(dataDir, THUMB_PACKS_RELATIVE_DIR))
}

/**
 * 读取单个文件字节数；不存在或不可读时返回 0。
 *
 * @param path 文件路径
 * @returns 字节数
 */
async function fileBytes(path: string): Promise<number> {
    try {
        return (await stat(path)).size
    } catch {
        return 0
    }
}

/**
 * 读取 Pixiv 缓存占用：`cache/pixiv` 下的 pack、临时文件与 `pixiv.cache.db`。
 *
 * backup 与 exports 属于留档/导出而非可重建缓存，不计入「Pixiv 缓存」。
 *
 * @param dataDir 数据目录
 * @returns 字节数
 */
async function pixivBytesOf(dataDir: string): Promise<number> {
    let total = await directoryBytes(join(dataDir, DATA_LAYOUT_DIRS.cache, DATA_LAYOUT_DIRS.pixiv))
    for (const file of ['pixiv.cache.db', 'pixiv.cache.db-wal', 'pixiv.cache.db-shm']) {
        total += await fileBytes(join(dataDir, file))
    }
    return total
}

/**
 * 读取缩略图索引行数。
 *
 * @param database 应用数据库
 * @returns 索引行数
 */
function thumbEntriesOf(dataDir: string): number {
    const database = openThumbsCacheDatabase(join(dataDir, 'cache'))
    const row = database.prepare('SELECT COUNT(*) AS count FROM thumbs').get() as
        { count: number } | undefined
    return Number(row?.count ?? 0)
}

/**
 * 读取存储与缓存信息。
 *
 * 结果缓存 30 秒：磁盘占用统计是 O(文件数) 的遍历，不值得每次进设置页都重算。
 *
 * @param database 应用数据库
 * @param dataDir 数据目录
 * @returns 存储信息
 */
export async function readStorageInfo(
    _database: AppDatabase,
    dataDir: string,
): Promise<StorageInfo> {
    const now = Date.now()
    if (cached && cached.dataDir === dataDir && now - cached.at < cacheTtlMs) {
        return cached.value
    }
    const existing = pendingScans.get(dataDir)
    if (existing) {
        return existing
    }
    const generation = generationOf(dataDir)
    const task = (async (): Promise<StorageInfo> => {
        const cacheDir = join(dataDir, DATA_LAYOUT_DIRS.cache)
        const thumbBytes = await thumbBytesOf(dataDir)
        const remoteBytes = await directoryBytes(join(cacheDir, 'remote'))
        const pixivBytes = await pixivBytesOf(dataDir)
        const value: StorageInfo = {
            dataDir,
            cacheDir,
            thumbBytes,
            thumbEntries: thumbEntriesOf(dataDir),
            remoteBytes,
            pixivBytes,
            totalBytes: thumbBytes + remoteBytes + pixivBytes,
        }
        if (generationOf(dataDir) === generation) {
            cached = { dataDir, at: Date.now(), value }
        }
        return value
    })()
    pendingScans.set(dataDir, task)
    try {
        return await task
    } finally {
        if (pendingScans.get(dataDir) === task) {
            pendingScans.delete(dataDir)
        }
    }
}

/** 全部缓存清理范围。 */
const allScopes: readonly ClearCacheScope[] = ['thumb', 'remote']

/**
 * 清空指定范围的缓存。
 *
 * 缩略图范围删除 pack 文件并清空 `thumb_index` 索引，远程范围删除远程图片缓存目录，
 * Pixiv 范围等价于清空四个 Pixiv 缓存分区（含索引行）；
 * 未勾选的部分原样保留，相册原图始终不受影响。
 *
 * @param database 应用数据库
 * @param dataDir 数据目录
 * @param scopes 清理范围，缺省同时清理缩略图、远程缓存与 Pixiv 分区
 * @returns 清理结果
 */
export async function clearStorageCache(
    _database: AppDatabase,
    dataDir: string,
    scopes: readonly ClearCacheScope[] = allScopes,
): Promise<ClearCacheResult> {
    const cacheDir = join(dataDir, 'cache')
    const clearThumb = scopes.includes('thumb')
    const clearRemote = scopes.includes('remote')
    let removedBytes = 0
    let removedEntries = 0
    if (clearThumb) {
        removedBytes += await thumbBytesOf(dataDir)
        const packDir = join(dataDir, THUMB_PACKS_RELATIVE_DIR)
        if (existsSync(packDir)) {
            let names: string[]
            try {
                names = await readdir(packDir)
            } catch {
                names = []
            }
            for (const name of names) {
                if (!packNamePattern.test(name)) {
                    continue
                }
                try {
                    await unlink(join(packDir, name))
                } catch {
                    // 文件被占用时保留，下次清理继续处理
                }
            }
        }
        removedEntries = thumbEntriesOf(dataDir)
        await invalidateFdPool(packDir)
        invalidateThumbIndex(cacheDir)
        invalidateThumbBytes(cacheDir)
        resetThumbAccesses()
        const thumbsDb = openThumbsCacheDatabase(cacheDir)
        thumbsDb.prepare('DELETE FROM thumbs').run()
    }
    if (clearRemote) {
        const remoteDir = join(cacheDir, 'remote')
        removedBytes += await directoryBytes(remoteDir)
        if (existsSync(remoteDir)) {
            try {
                await rm(remoteDir, { recursive: true, force: true })
            } catch {
                // 目录被占用时保留
            }
        }
    }
    cached = null
    scanGenerations.set(dataDir, generationOf(dataDir) + 1)
    pendingScans.delete(dataDir)
    return { removedBytes, removedEntries }
}
