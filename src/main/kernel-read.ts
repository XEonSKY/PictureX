import type { AppDatabase } from './data/database'
import { existsSync, statSync } from 'node:fs'
import { fromUnixSeconds } from './data/util/time'
import { isLooseAlbum, looseRootPath, unbindLooseAssets } from './data/album/loose'
import { unlinkMissingAssetsAsync } from './data/album/linked'
import { getAlbumStoreRevision, openAlbumStore, type AlbumStore } from './data/album/album-store'
import { getAlbumRegistryRevision, listAlbumRecords, type AlbumRecord } from './data/album/registry'
import { readAlbumMeta } from './data/album/album-meta'
import type { AlbumIndexJson } from '../renderer/contracts'
import {
    assetIdOf,
    buildMediaUrl,
    buildThumbUrls,
    toAlbumStatus,
    type AlbumStatusValue,
} from './asset-rows'

/**
 * 相册读取与状态扫描（0.4.0）。
 *
 * 相册摘要的计数与封面从相册库实时读取；全局相册（loose）汇总全部相册。
 */

/** 相册读取依赖。 */
export interface EngineReaderDeps {
    /** 应用数据库 */
    readonly database: AppDatabase
    /** 媒体签名密钥 */
    readonly mediaSecret: string
    /** 日志 */
    readonly logger: {
        info(message: string, meta?: unknown): void
        warn(message: string, meta?: unknown): void
    }
    /**
     * 关联相册清理出失效文件后的回调。
     *
     * @param albumId 相册 ID
     * @returns 无
     */
    readonly onAlbumUnlinked?: (albumId: number) => void
}

/** 相册摘要。 */
export interface AlbumSummaryView {
    /** 相册 ID */
    id: number
    /** 名称 */
    name: string
    /** 资产数 */
    assetCount: number
    /** 图片数 */
    imageCount: number
    /** 视频数 */
    videoCount: number
    /** 封面资产 ID */
    coverAssetId: string | null
    /** 封面序号 */
    coverSeq: number | null
    /** 封面地址 */
    coverUrl: string | null
    /** 封面多档地址 */
    coverUrls: Partial<Record<number, string>> | null
    /** 更新时间（毫秒） */
    updatedAt: number
    /** 生效状态 */
    status: AlbumStatusValue
    /** 是否 Pixiv 模式 */
    pixivMode: boolean
    /** 相册形态（契约兼容命名） */
    kind: 'owned' | 'linked'
    /** 相册根目录 */
    rootPath: string | null
}

/** 相册读取器。 */
export interface EngineReader {
    /**
     * 读取单个相册摘要。
     *
     * @param albumId 相册 ID
     * @param revision 主线程写代次令牌（跨线程调用时用于缓存失效）
     * @returns 相册摘要
     */
    readAlbumSummary(albumId: number, revision?: string): AlbumSummaryView
    /** 计算关联相册的生效状态 */
    linkedStatusOf: (
        albumId: number,
        kind: string,
        rootPath: string,
        stored: string,
    ) => AlbumStatusValue
    /** 清理失效的关联记录 */
    sweepLinkedAlbums: () => Promise<void>
    /** 节流清理失效的关联记录 */
    sweepLinkedAlbumsThrottled: () => Promise<void>
    /** 本轮扫描读不到内容的关联相册 */
    readonly unreadableAlbums: Set<number>
    /** 引擎关闭前调用 */
    dispose: () => void
}

/** 摘要所需的资产引用。 */
interface AlbumAssetRef {
    album_id: number
    file_id: number
}

/** 单册摘要统计。 */
interface AlbumAssetStats {
    assetCount: number
    imageCount: number
    videoCount: number
    cover: (AlbumAssetRef & { sortAt: number }) | null
}

/**
 * 在相册库内聚合活动资产计数与最新封面，避免把整册资产行读入内存。
 *
 * @param store 相册库
 * @returns 单册统计
 */
function readAlbumAssetStats(store: AlbumStore): AlbumAssetStats {
    const counts = store
        .prepare(
            `SELECT COUNT(*) AS total,
                    COALESCE(SUM(CASE WHEN f.kind = 'video' THEN 1 ELSE 0 END), 0) AS videos
             FROM album_files f
             WHERE f.album_id = ? AND f.deleted_at IS NULL`,
        )
        .get(store.albumId) as { total: number; videos: number } | undefined
    const total = Number(counts?.total ?? 0)
    const videos = Number(counts?.videos ?? 0)
    const latest = store
        .prepare(
            `SELECT f.album_id AS album_id, f.file_id AS file_id,
                    COALESCE(e.taken_at, f.added_at) AS sort_at
             FROM album_files f
             LEFT JOIN album_file_exts e
               ON e.album_id = f.album_id AND e.file_id = f.file_id
             WHERE f.album_id = ? AND f.deleted_at IS NULL
             ORDER BY f.sort_at DESC, f.album_id DESC, f.file_id DESC
             LIMIT 1`,
        )
        .get(store.albumId) as { album_id: number; file_id: number; sort_at: number } | undefined
    return {
        assetCount: total,
        imageCount: total - videos,
        videoCount: videos,
        cover: latest
            ? {
                  album_id: Number(latest.album_id),
                  file_id: Number(latest.file_id),
                  sortAt: Number(latest.sort_at ?? 0),
              }
            : null,
    }
}

/**
 * 创建相册读取器。
 *
 * @param deps 数据库、签名密钥与日志
 * @returns 读取器
 */
export function createEngineReader(deps: EngineReaderDeps): EngineReader {
    const { database, mediaSecret, logger, onAlbumUnlinked } = deps
    /** 相册摘要短时缓存：避免排序/刷新时反复执行每册两条聚合查询。 */
    const summaryCache = new Map<
        number,
        { readonly at: number; readonly signature: string; readonly value: AlbumSummaryView }
    >()

    /**
     * 计算相册摘要缓存签名：登记代次 + 相关相册库写入代次 + 主线程令牌。
     *
     * @param record 相册登记
     * @param revision 主线程写代次令牌；worker 内本线程代次不会变化，靠该令牌失效
     * @returns 签名
     */
    function summarySignature(record: AlbumRecord, revision?: string): string {
        const registry = getAlbumRegistryRevision()
        if (isLooseAlbum(record.type, record.path)) {
            const parts = listAlbumRecords(database).map(
                (album) =>
                    `${String(album.album_id)}:${String(getAlbumStoreRevision(album.album_id))}`,
            )
            return `${String(registry)}|loose|${parts.join(',')}|${revision ?? ''}`
        }
        return `${String(registry)}|${String(record.album_id)}|${String(getAlbumStoreRevision(record.album_id))}|${record.path}|${revision ?? ''}`
    }

    /**
     * 读取单个相册摘要。
     *
     * @param albumId 相册 ID
     * @param revision 主线程写代次令牌（跨线程调用时用于缓存失效）
     * @returns 相册摘要
     * @throws {AppError} 相册不存在时抛出
     */
    function readAlbumSummary(albumId: number, revision?: string): AlbumSummaryView {
        const record = listAlbumRecords(database).find((item) => item.album_id === albumId)
        if (!record) {
            throw new Error(`相册不存在：${String(albumId)}`)
        }
        const signature = summarySignature(record, revision)
        const cached = summaryCache.get(albumId)
        if (cached !== undefined && cached.signature === signature) {
            return cached.value
        }
        const remember = (value: AlbumSummaryView): AlbumSummaryView => {
            summaryCache.set(albumId, { at: Date.now(), signature, value })
            return value
        }
        if (isLooseAlbum(record.type, record.path)) {
            let assetCount = 0
            let imageCount = 0
            let videoCount = 0
            let cover: AlbumAssetStats['cover'] = null
            for (const album of listAlbumRecords(database)) {
                try {
                    const stats = readAlbumAssetStats(openAlbumStore(database, album.album_id))
                    assetCount += stats.assetCount
                    imageCount += stats.imageCount
                    videoCount += stats.videoCount
                    const candidate = stats.cover
                    if (
                        candidate &&
                        (cover === null ||
                            candidate.sortAt > cover.sortAt ||
                            (candidate.sortAt === cover.sortAt &&
                                (candidate.album_id > cover.album_id ||
                                    (candidate.album_id === cover.album_id &&
                                        candidate.file_id > cover.file_id))))
                    ) {
                        cover = candidate
                    }
                } catch {
                    // 离线相册跳过。
                }
            }
            return remember(
                buildSummary(record, {
                    assetCount,
                    imageCount,
                    videoCount,
                    cover,
                }),
            )
        }
        const normalRootReady =
            record.type !== 'normal' ||
            (() => {
                try {
                    return statSync(record.path).isDirectory()
                } catch {
                    return false
                }
            })()
        if (!normalRootReady) {
            return remember(
                buildSummary(record, {
                    assetCount: 0,
                    imageCount: 0,
                    videoCount: 0,
                    cover: null,
                }),
            )
        }
        const store = openAlbumStore(database, albumId)
        const meta = readAlbumMeta(database, albumId)
        const stats = readAlbumAssetStats(store)
        let cover: AlbumAssetStats['cover'] = stats.cover
        if (meta?.coverFileId !== null && meta?.coverFileId !== undefined) {
            const explicit = store.getFile(meta.coverFileId, false)
            if (explicit) {
                cover = { album_id: explicit.album_id, file_id: explicit.file_id, sortAt: 0 }
            }
        }
        return remember(
            buildSummary(
                record,
                {
                    assetCount: stats.assetCount,
                    imageCount: stats.imageCount,
                    videoCount: stats.videoCount,
                    cover,
                },
                meta,
            ),
        )
    }

    /**
     * 组装摘要。
     *
     * @param record 相册登记
     * @param stats 计数与封面
     * @returns 摘要
     */
    function buildSummary(
        record: AlbumRecord,
        stats: {
            assetCount: number
            imageCount: number
            videoCount: number
            cover: AlbumAssetRef | null
        },
        knownMeta?: AlbumIndexJson | null,
    ): AlbumSummaryView {
        const kind: 'owned' | 'linked' = record.type === 'link' ? 'linked' : 'owned'
        const loose = isLooseAlbum(record.type, record.path)
        const storedStatus =
            record.type === 'link'
                ? linkedStatusOf(record.album_id, kind, record.path, 'online')
                : existsSync(record.path)
                  ? 'online'
                  : 'offline'
        const status = loose ? 'online' : storedStatus
        const meta =
            knownMeta !== undefined
                ? knownMeta
                : record.type === 'normal' || record.type === 'link'
                  ? readAlbumMeta(database, record.album_id)
                  : null
        const cover = stats.cover
        return {
            id: record.album_id,
            name: record.name,
            assetCount: stats.assetCount,
            imageCount: stats.imageCount,
            videoCount: stats.videoCount,
            coverAssetId: cover ? assetIdOf(cover.album_id, cover.file_id) : null,
            coverSeq: cover?.file_id ?? null,
            coverUrl: cover
                ? buildMediaUrl(mediaSecret, cover.album_id, cover.file_id, 'thumb')
                : null,
            coverUrls: cover ? buildThumbUrls(mediaSecret, cover.album_id, cover.file_id) : null,
            updatedAt: fromUnixSeconds(record.updated_at),
            status,
            pixivMode: meta?.pixivMode === true,
            kind,
            rootPath: loose ? looseRootPath : record.path,
        }
    }

    const unreadableLinkedAlbums = new Set<number>()
    const linkedStatusCache = new Map<string, { at: number; status: AlbumStatusValue }>()
    const linkedStatusTtlMs = 30_000

    /**
     * 关联相册按源目录是否仍存在决定在线状态。
     *
     * @param albumId 相册 ID
     * @param kind 相册形态（owned/linked）
     * @param rootPath 相册根目录
     * @param stored 存储状态
     * @returns 生效状态
     */
    function linkedStatusOf(
        albumId: number,
        kind: string,
        rootPath: string,
        stored: string,
    ): AlbumStatusValue {
        if (kind !== 'linked') {
            return toAlbumStatus(stored)
        }
        if (isLooseAlbum('link', rootPath)) {
            return 'online'
        }
        if (unreadableLinkedAlbums.has(albumId)) {
            return 'error'
        }
        const key = `${String(albumId)}:${rootPath}`
        const now = Date.now()
        const cached = linkedStatusCache.get(key)
        if (cached && now - cached.at < linkedStatusTtlMs) {
            return cached.status
        }
        const status: AlbumStatusValue = (() => {
            try {
                return statSync(rootPath).isDirectory() ? 'online' : 'offline'
            } catch {
                return 'offline'
            }
        })()
        linkedStatusCache.delete(key)
        linkedStatusCache.set(key, { at: now, status })
        while (linkedStatusCache.size > 32) {
            const oldest = linkedStatusCache.keys().next().value
            if (oldest === undefined) {
                break
            }
            linkedStatusCache.delete(oldest)
        }
        return status
    }

    let linkedSweepDone = false
    let disposed = false

    /**
     * 清理所有关联相册中已消失文件的记录。
     *
     * @returns 无
     */
    async function sweepLinkedAlbums(): Promise<void> {
        if (linkedSweepDone || disposed) {
            return
        }
        linkedSweepDone = true
        const rows = listAlbumRecords(database).filter((row) => row.type === 'link')
        for (const row of rows) {
            if (disposed) {
                return
            }
            if (isLooseAlbum(row.type, row.path)) {
                try {
                    const removed = (await unbindLooseAssets(database, row.album_id)).removed
                    if (removed > 0) {
                        logger.info('Loose media unlinked stale records', {
                            albumId: row.album_id,
                            removed,
                        })
                    }
                } catch (error) {
                    logger.warn('Loose media cleanup failed', {
                        albumId: row.album_id,
                        error: error instanceof Error ? error.message : String(error),
                    })
                }
                continue
            }
            if (!existsSync(row.path)) {
                continue
            }
            try {
                const result = await unlinkMissingAssetsAsync(database, row.album_id, row.path)
                if (result.skipped) {
                    unreadableLinkedAlbums.add(row.album_id)
                    logger.warn('Skipped linked-album cleanup this round', {
                        albumId: row.album_id,
                    })
                    continue
                }
                unreadableLinkedAlbums.delete(row.album_id)
                if (result.removed > 0) {
                    onAlbumUnlinked?.(row.album_id)
                }
            } catch (error) {
                logger.warn('Linked-album cleanup failed', {
                    albumId: row.album_id,
                    error: error instanceof Error ? error.message : String(error),
                })
            }
        }
    }

    let lastLinkedSweepAt = 0
    const linkedSweepIntervalMs = 30_000

    /**
     * 节流扫描关联相册的在线状态。
     *
     * @returns 无
     */
    async function sweepLinkedAlbumsThrottled(): Promise<void> {
        const now = Date.now()
        if (disposed || now - lastLinkedSweepAt < linkedSweepIntervalMs) {
            return
        }
        lastLinkedSweepAt = now
        await new Promise((resolve) => {
            setTimeout(resolve, 0)
        })
        if (disposed) {
            return
        }
        try {
            await sweepLinkedAlbums()
        } catch (error) {
            logger.warn('Linked-album sweep failed', {
                error: error instanceof Error ? error.message : String(error),
            })
        }
    }

    return {
        readAlbumSummary,
        linkedStatusOf,
        sweepLinkedAlbums,
        sweepLinkedAlbumsThrottled,
        unreadableAlbums: unreadableLinkedAlbums,
        dispose: () => {
            disposed = true
        },
    }
}
