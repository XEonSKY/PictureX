import type { AppDatabase } from './data/database'
import { existsSync, statSync } from 'node:fs'
import { AppError } from '../renderer/contracts'
import { fromUnixSeconds } from './data/util/time'
import { albumDataDirOf } from './data/album'
import { detectLegacyAlbumPackage } from './data/album/layout'
import { isLooseAlbum } from './data/album/loose'
import { unlinkMissingAssetsAsync } from './data/album/linked'
import { unbindLooseAssets } from './data/album/loose'
import {
    buildMediaUrl,
    buildThumbUrls,
    toAlbumStatus,
    type AlbumRow,
    type AlbumStatusValue,
} from './asset-rows'

/**
 * 相册读取与状态扫描。
 *
 * 这些函数原来散落在 createEngine 的巨型闭包里，只依赖数据库、签名密钥与日志；
 * 抽成工厂后引擎主体只负责生命周期与路由接线，读取逻辑可以单独推理与测试。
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
     * 关联相册清理出失效文件后的回调；载荷只传相册 ID。
     *
     * 用于让内置模块（如 Pixiv）清理自有孤儿行，取代原全局事件总线。
     *
     * @param albumId 相册 ID
     * @returns 无
     */
    readonly onAlbumUnlinked?: (albumId: string) => void
}

/**
 * 相册计数聚合列。
 *
 * 以 `assets` 按 `album_id` 分组统计资产、图片与视频数量，列别名与
 * {@link AlbumSummaryView} 的计数字段一一对应；单册摘要与相册列表共用这一份口径，
 * 避免两处 `kind` 判定或删除过滤条件漂移。调用方负责提供 `FROM`、`WHERE` 与 `GROUP BY`。
 */
export const albumCountColumns = `COUNT(*) AS asset_count,
                    SUM(CASE WHEN kind <> 'video' THEN 1 ELSE 0 END) AS image_count,
                    SUM(CASE WHEN kind = 'video' THEN 1 ELSE 0 END) AS video_count`

/**
 * 封面资产选择子句。
 *
 * 列表与单册摘要共用同一份 SQL：显式封面被删除时回退到最新一张，
 * 两处各写一遍极易出现一处改、一处漏。
 */
export const albumCoverColumns = `(SELECT x.global_id FROM assets x
                     WHERE x.album_id = a.id AND x.deleted_at IS NULL
                     AND x.seq = COALESCE(
                         (SELECT z.seq FROM assets z
                          WHERE z.album_id = a.id AND z.seq = a.cover_seq
                            AND z.deleted_at IS NULL),
                         (SELECT y.seq FROM assets y
                          WHERE y.album_id = a.id AND y.deleted_at IS NULL
                          ORDER BY COALESCE(y.taken_at, y.added_at) DESC, y.seq DESC LIMIT 1))
                     LIMIT 1) AS cover_asset_id,
                    COALESCE(
                        (SELECT z.seq FROM assets z
                         WHERE z.album_id = a.id AND z.seq = a.cover_seq
                           AND z.deleted_at IS NULL),
                        (SELECT y.seq FROM assets y
                         WHERE y.album_id = a.id AND y.deleted_at IS NULL
                         ORDER BY COALESCE(y.taken_at, y.added_at) DESC, y.seq DESC LIMIT 1)) AS cover_seq`

/** 相册摘要。 */
export interface AlbumSummaryView {
    /** 相册 ID */
    id: string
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
    /** 更新时间 */
    updatedAt: number
    /** 生效状态 */
    status: AlbumStatusValue
    /** 离线原因；命中 0.1.0 旧布局时为 `'legacy-layout'`，正常省略 */
    statusReason?: 'legacy-layout'
    /** 是否 Pixiv 模式 */
    pixivMode: boolean
    /** 相册形态 */
    kind: 'owned' | 'linked'
    /** 相册根目录 */
    rootPath: string | null
}

/** 相册读取器。 */
export interface EngineReader {
    /** 读取单个相册摘要 */
    readAlbumSummary(albumId: string): AlbumSummaryView
    /** 计算关联相册的生效状态 */
    linkedStatusOf(
        albumId: string,
        kind: string,
        rootPath: string,
        stored: string,
    ): AlbumStatusValue
    /** 清理失效的关联记录 */
    sweepLinkedAlbums(): Promise<void>
    /** 节流清理失效的关联记录 */
    sweepLinkedAlbumsThrottled(): Promise<void>
    /** 本轮扫描读不到内容的关联相册；路由层会按需增删 */
    readonly unreadableAlbums: Set<string>
    /** 引擎关闭前调用：取消尚未执行的延迟扫描，避免关闭后访问数据库 */
    dispose(): void
}

/**
 * 只读判定普通相册是否为 0.1.0 旧布局。
 *
 * 关联相册与散装媒体不是 0.1.0 相册包，直接跳过。命中即返回离线原因，调用方据此覆盖状态。
 *
 * @param kind 相册形态
 * @param rootPath 相册根目录
 * @returns 命中旧布局时返回 `'legacy-layout'`，否则 `undefined`
 */
function legacyLayoutReasonOf(kind: string, rootPath: string | null): 'legacy-layout' | undefined {
    if (kind !== 'owned' || rootPath === null || rootPath.length === 0) {
        return undefined
    }
    return detectLegacyAlbumPackage(albumDataDirOf(rootPath)) ? 'legacy-layout' : undefined
}

/**
 * 创建相册读取器。
 *
 * @param deps 数据库、签名密钥与日志
 * @returns 读取器
 */
export function createEngineReader(deps: EngineReaderDeps): EngineReader {
    const { database, mediaSecret, logger, onAlbumUnlinked } = deps
    /**
     * 读取单个相册摘要。
     *
     * @param albumId 相册 ID
     * @returns 相册摘要
     * @throws {AppError} 相册不存在时抛出
     */
    function readAlbumSummary(albumId: string): {
        id: string
        name: string
        assetCount: number
        imageCount: number
        videoCount: number
        coverAssetId: string | null
        coverSeq: number | null
        coverUrl: string | null
        coverUrls: Partial<Record<number, string>> | null
        updatedAt: number
        status: AlbumStatusValue
        pixivMode: boolean
        kind: 'owned' | 'linked'
        rootPath: string | null
    } {
        const row = database
            .prepare(
                `SELECT a.id, a.name, a.status, a.pixiv_mode, a.kind, a.root_path,
                    COALESCE(a.last_synced_at, a.last_opened_at, 0) AS updated_at,
                    COALESCE(c.asset_count, 0) AS asset_count,
                    COALESCE(c.image_count, 0) AS image_count,
                    COALESCE(c.video_count, 0) AS video_count,
                    ${albumCoverColumns}
                 FROM albums a
                 LEFT JOIN (
                     SELECT album_id, ${albumCountColumns}
                     FROM assets INDEXED BY assets_album_kind_idx
                     WHERE deleted_at IS NULL AND album_id = ?
                     GROUP BY album_id
                 ) c ON c.album_id = a.id
                 WHERE a.id = ?`,
            )
            .get(albumId, albumId) as AlbumRow | undefined
        if (!row) {
            throw new AppError('NOT_FOUND', '相册不存在')
        }
        if (isLooseAlbum(row.kind, row.root_path)) {
            // 全局相册即全局图库：计数与封面取全部相册的资产，打开后也是全库列表。
            const totals = database
                .prepare(
                    `SELECT COUNT(*) AS assets,
                        COALESCE(SUM(CASE WHEN kind <> 'video' THEN 1 ELSE 0 END), 0) AS images,
                        COALESCE(SUM(CASE WHEN kind = 'video' THEN 1 ELSE 0 END), 0) AS videos
                     FROM assets INDEXED BY assets_album_kind_idx WHERE deleted_at IS NULL`,
                )
                .get() as { assets: number; images: number; videos: number }
            const cover = database
                .prepare(
                    `SELECT album_id, seq, global_id FROM assets
                     WHERE deleted_at IS NULL
                     ORDER BY COALESCE(taken_at, added_at) DESC, album_id DESC, seq DESC LIMIT 1`,
                )
                .get() as { album_id: string; seq: number; global_id: string } | undefined
            return {
                id: row.id,
                name: row.name,
                assetCount: totals.assets,
                imageCount: totals.images,
                videoCount: totals.videos,
                coverAssetId: cover?.global_id ?? null,
                coverSeq: cover?.seq ?? null,
                coverUrl:
                    cover === undefined
                        ? null
                        : buildMediaUrl(mediaSecret, cover.album_id, cover.seq, 'thumb'),
                coverUrls:
                    cover === undefined
                        ? null
                        : buildThumbUrls(mediaSecret, cover.album_id, cover.seq),
                updatedAt: fromUnixSeconds(row.updated_at),
                status: linkedStatusOf(row.id, row.kind, row.root_path, row.status),
                pixivMode: false,
                kind: 'linked',
                rootPath: row.root_path,
            }
        }
        const statusReason = legacyLayoutReasonOf(row.kind, row.root_path)
        return {
            id: row.id,
            name: row.name,
            assetCount: row.asset_count,
            imageCount: row.image_count,
            videoCount: row.video_count,
            coverAssetId: row.cover_asset_id,
            coverSeq: row.cover_seq,
            coverUrl:
                row.cover_seq === null
                    ? null
                    : buildMediaUrl(mediaSecret, row.id, row.cover_seq, 'thumb'),
            coverUrls:
                row.cover_seq === null ? null : buildThumbUrls(mediaSecret, row.id, row.cover_seq),
            updatedAt: fromUnixSeconds(row.updated_at),
            // 命中 0.1.0 旧布局：强制离线并带上原因，提示先用 0.2.0 升级；磁盘零改动。
            status:
                statusReason === 'legacy-layout'
                    ? 'offline'
                    : linkedStatusOf(row.id, row.kind, row.root_path, row.status),
            ...(statusReason === undefined ? {} : { statusReason }),
            pixivMode: row.pixiv_mode === 1,
            kind: row.kind === 'linked' ? ('linked' as const) : ('owned' as const),
            rootPath: row.root_path,
        }
    }

    /** 本轮扫描中源目录树读不到内容的关联相册；只存在于内存，下次成功扫描即清除。 */
    const unreadableLinkedAlbums = new Set<string>()

    /**
     * 关联相册在线状态的短缓存。
     *
     * 源目录可能位于机械硬盘、移动硬盘或网络盘，一次 stat 在冷启动时能到数百毫秒；
     * 相册列表每行都会问一次状态，没有缓存时翻页与首页会被反复拖慢。
     */
    const linkedStatusCache = new Map<string, { at: number; status: AlbumStatusValue }>()
    const linkedStatusTtlMs = 30_000

    /**
     * 关联相册按源目录是否仍存在决定在线状态。
     *
     * 文件被移走或删除时相册自动转为离线（数据仍留在本地库，目录恢复后自动回到在线），
     * 挂载点还在但内容读不到的相册报错而不是离线，提示用户去检查网络盘，
     * 相册包保持引擎记录的原始状态。
     *
     * @param albumId 相册 ID
     * @param kind 相册形态
     * @param rootPath 相册根目录
     * @param stored 引擎记录的状态
     * @returns 生效状态
     */
    function linkedStatusOf(
        albumId: string,
        kind: string,
        rootPath: string,
        stored: string,
    ): AlbumStatusValue {
        if (kind !== 'linked') {
            return toAlbumStatus(stored)
        }
        // 散装媒体没有源目录：记录各自带绝对路径，不存在整册离线。
        if (isLooseAlbum(kind, rootPath)) {
            return 'online'
        }
        if (unreadableLinkedAlbums.has(albumId)) {
            return 'error'
        }
        const key = `${albumId}:${rootPath}`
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

    /** 全局库首次读取时的失效关联清理是否已执行。 */
    let linkedSweepDone = false
    /** 引擎是否已关闭：延迟扫描在关闭后必须直接退出。 */
    let disposed = false

    /**
     * 清理所有关联相册中已消失文件的记录。
     *
     * 只在每个引擎进程第一次读取全局图库时执行一次：用户删掉/移走文件后，
     * 全局库里那几条记录会在下一次进入图库时自动消失，无需手动刷新相册。
     *
     * @returns 无
     */
    async function sweepLinkedAlbums(): Promise<void> {
        if (linkedSweepDone || disposed) {
            return
        }
        linkedSweepDone = true
        const rows = database
            .prepare("SELECT id, root_path FROM albums WHERE kind = 'linked'")
            .all() as { id: string; root_path: string }[]
        for (const row of rows) {
            if (disposed) {
                return
            }
            // 散装媒体逐条校验绝对路径：文件不在了、或已被别的相册收录，就解绑。
            if (isLooseAlbum('linked', row.root_path)) {
                try {
                    const removed = unbindLooseAssets(database, row.id).removed
                    if (removed > 0) {
                        logger.info('Loose media unlinked stale records', {
                            albumId: row.id,
                            removed,
                        })
                    }
                } catch (error) {
                    logger.warn('Loose media cleanup failed', {
                        albumId: row.id,
                        error: error instanceof Error ? error.message : String(error),
                    })
                }
                continue
            }
            if (!existsSync(row.root_path)) {
                continue
            }
            try {
                const result = await unlinkMissingAssetsAsync(database, row.id, row.root_path)
                if (result.skipped) {
                    // 读不到内容或待删比例过大：保留记录，只把相册标成异常，等用户确认。
                    unreadableLinkedAlbums.add(row.id)
                    logger.warn('Skipped linked-album cleanup this round', { albumId: row.id })
                    continue
                }
                unreadableLinkedAlbums.delete(row.id)
                // 清理出失效文件后通知内置模块（如 Pixiv）回收孤儿行；无删除时不打扰。
                if (result.removed > 0) {
                    onAlbumUnlinked?.(row.id)
                }
            } catch (error) {
                logger.warn('Linked-album cleanup failed', {
                    albumId: row.id,
                    error: error instanceof Error ? error.message : String(error),
                })
            }
        }
    }

    /** 关联相册状态扫描节流：避免每次翻页对网络盘做多次 stat。 */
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
        // 让当前请求先返回：首轮扫描要访问可能很慢的磁盘（机械盘/网络盘），
        // 不能把它算进图库首屏的响应时间。
        await new Promise((resolve) => {
            setTimeout(resolve, 0)
        })
        if (disposed) {
            return
        }
        try {
            await sweepLinkedAlbums()
        } catch (error) {
            // 后台扫描失败只记日志：它不承载用户请求，不应变成未处理的拒绝。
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
