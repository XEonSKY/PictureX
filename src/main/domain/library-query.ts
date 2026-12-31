import { basename } from 'node:path'
import type { AppDatabase } from '../data/database'
import {
    getAlbumStoreRevision,
    getAlbumTagRevision,
    openAlbumStore,
} from '../data/album/album-store'
import { listAlbumRecords } from '../data/album/registry'
import { parseTagId } from '../data/tags/tags'
import { escapeLike } from '../data/util'
import { LIBRARY_CURSOR_VERSION } from '../kernel-helpers'

/**
 * 全库图库查询参数（已由路由完成游标解码与 Zod 校验）。
 *
 * 该结构与 worker 消息同一份定义：只含可结构化克隆的纯数据，不得携带函数或类实例。
 */
export interface LibraryQueryParams {
    /** 单页数量 */
    readonly limit: number
    /** 已解码的 keyset 游标；null 表示第一页 */
    readonly cursor: {
        readonly value: number
        readonly albumId: number
        readonly seq: number
    } | null
    /** `albumId:tagId` 形式的原始标签引用 */
    readonly tagRefs: readonly string[]
    /** 已归一化的小写关键词；空串表示不过滤 */
    readonly keyword: string
    /** 仅收藏 */
    readonly favoriteOnly: boolean
    /** 仅文件名带 Pixiv 作品号的资产（粗筛，渲染层再精确判定） */
    readonly pixivOnly: boolean
    /**
     * 主线程写代次令牌。
     *
     * 查询 worker 看不到主线程的写入代次，主线程派发任务时附带该令牌，
     * 使 worker 侧的总数缓存可在主线程写入后精确失效；省略时按短 TTL 兜底。
     */
    readonly revision?: string
}

/**
 * 资产列表行（列表精简 DTO）：单册与全库图库列表共用同一字段口径。
 *
 * 列表与详情字段分离：不携带 `meta_json`、`sha256`、`phash`、`mime`、`duration_ms`
 * 等仅详情/分析需要的字段，减少跨线程传递与列表阶段的列读取。
 */
export interface AssetListRow {
    /** 所属相册 ID */
    readonly album_id: number
    /** 相册内资产序号 */
    readonly file_id: number
    /** 相对存储键（维度探查等后台任务复用） */
    readonly storage_key: string
    /** 由 storage_key 推导的文件名 */
    readonly filename: string
    /** 媒体类型 */
    readonly kind: 'image' | 'video'
    /** 宽度 */
    readonly width: number
    /** 高度 */
    readonly height: number
    /** 拍摄时间（Unix 秒） */
    readonly taken_at: number | null
    /** 字节数 */
    readonly size: number
    /** 入库时间（Unix 秒） */
    readonly added_at: number
    /** 是否收藏（0/1） */
    readonly favorite: number
    /** 删除时间（Unix 秒）；图库列表只含活动资产，回收站列表才有值 */
    readonly deleted_at: number | null
}

/** 全库图库单页查询结果。 */
export interface LibraryQueryResult {
    /** 当前页资产行（已按全局排序） */
    readonly rows: AssetListRow[]
    /** 过滤后的总行数 */
    readonly total: number
    /** 下一页游标；没有更多时为 null */
    readonly nextCursor: string | null
}

/** 全库图库单册筛选总数缓存条目。 */
interface LibraryTotalCacheEntry {
    /** 写入代次签名：相册库代次 + 标签代次 + 主线程令牌 */
    readonly signature: string
    /** 写入缓存时间（毫秒） */
    readonly at: number
    /** 过滤后的总数 */
    readonly total: number
}

/** 按数据库隔离的筛选总数缓存：键为相册与筛选条件指纹。 */
const libraryTotalCaches = new WeakMap<AppDatabase, Map<string, LibraryTotalCacheEntry>>()

/** 无主线程令牌时的总数缓存新鲜期（毫秒）。 */
const libraryTotalCacheTtlMs = 3_000

/** 单库总数缓存条目上限，超出时淘汰最早插入项。 */
const libraryTotalCacheLimit = 512

/**
 * 读取或计算单册筛选总数。
 *
 * @param database 应用数据库
 * @param key 相册与筛选条件指纹
 * @param signature 写入代次签名
 * @param hasRevisionToken 是否携带主线程令牌（携带时仅按签名失效）
 * @param compute 未命中时的 COUNT 计算
 * @returns 总数
 */
function readLibraryTotal(
    database: AppDatabase,
    key: string,
    signature: string,
    hasRevisionToken: boolean,
    compute: () => number,
): number {
    let cache = libraryTotalCaches.get(database)
    if (cache === undefined) {
        cache = new Map()
        libraryTotalCaches.set(database, cache)
    }
    const now = Date.now()
    const cached = cache.get(key)
    if (
        cached !== undefined &&
        cached.signature === signature &&
        (hasRevisionToken || now - cached.at < libraryTotalCacheTtlMs)
    ) {
        return cached.total
    }
    const total = compute()
    if (cache.size >= libraryTotalCacheLimit) {
        const oldest = cache.keys().next().value
        if (oldest !== undefined) {
            cache.delete(oldest)
        }
    }
    cache.delete(key)
    cache.set(key, { signature, at: now, total })
    return total
}

/**
 * 把列表 SQL 投影出的精简列直接构造为列表行（不经过完整资产行中间对象）。
 *
 * 单册与全库图库列表共用同一字段口径：只读取摘要所需列，详情字段在详情路由再查。
 *
 * @param row 查询行
 * @returns 列表行
 */
export function listAssetRowFromSql(row: Record<string, unknown>): AssetListRow {
    const nullableNumber = (value: unknown): number | null =>
        value === null || value === undefined ? null : Number(value)
    const rawStorageKey = row['storage_key']
    const storageKey = typeof rawStorageKey === 'string' ? rawStorageKey : ''
    return {
        album_id: Number(row['album_id']),
        file_id: Number(row['file_id']),
        storage_key: storageKey,
        filename: basename(storageKey.replaceAll('\\', '/')),
        kind: row['kind'] === 'video' ? 'video' : 'image',
        width: Number(row['width'] ?? 0),
        height: Number(row['height'] ?? 0),
        taken_at: nullableNumber(row['taken_at']),
        size: Number(row['size'] ?? 0),
        added_at: Number(row['added_at'] ?? 0),
        favorite: Number(row['favorite'] ?? 0),
        deleted_at: nullableNumber(row['deleted_at']),
    }
}

/**
 * 执行全库图库分页查询：跨相册 SQL 分页，每册只取自己的前 limit+1 条候选，
 * 再在内存里归并排序；关键词、Pixiv 文件名粗筛、标签与收藏全部下推 SQL。
 *
 * 结果直接是精简列表 DTO；单册总数按写入代次缓存，同一筛选条件下翻页不再重复 COUNT。
 * 该函数只读：可在主线程内联调用，也可在查询 worker 中执行。
 *
 * @param database 应用数据库（只读使用）
 * @param params 已解码的查询参数
 * @returns 当前页行、总数与下一页游标
 */
export function queryLibraryAssets(
    database: AppDatabase,
    params: LibraryQueryParams,
): LibraryQueryResult {
    const { limit, cursor, tagRefs, keyword, favoriteOnly, pixivOnly, revision } = params
    interface LibraryEntry {
        readonly row: AssetListRow
        readonly value: number
    }
    let total = 0
    const candidates: LibraryEntry[] = []
    for (const album of listAlbumRecords(database)) {
        let store: ReturnType<typeof openAlbumStore>
        try {
            store = openAlbumStore(database, album.album_id)
        } catch {
            continue
        }
        const refs: number[] = []
        let hasInvalidRef = false
        for (const raw of tagRefs) {
            const ref = parseTagId(raw, store.albumId)
            if (!ref || ref.albumId !== store.albumId) {
                hasInvalidRef = true
                break
            }
            refs.push(ref.tagId)
        }
        if (hasInvalidRef) {
            continue
        }
        const fromSql = `FROM album_files f
            LEFT JOIN album_file_exts e ON e.album_id = f.album_id AND e.file_id = f.file_id`
        const conditions = ['f.album_id = ?', 'f.deleted_at IS NULL']
        const filterParams: Array<string | number> = [store.albumId]
        if (favoriteOnly) {
            conditions.push('f.favorite = 1')
        }
        if (refs.length > 0) {
            const placeholders = refs.map(() => '?').join(', ')
            conditions.push(`f.file_id IN (
                SELECT ft.file_id FROM album_file_tags ft
                WHERE ft.album_id = f.album_id AND ft.tag_id IN (${placeholders})
                GROUP BY ft.file_id HAVING COUNT(DISTINCT ft.tag_id) = ?
            )`)
            filterParams.push(...refs, refs.length)
        }
        if (keyword.length > 0) {
            const pattern = `%${escapeLike(keyword)}%`
            const ftsUsable = Array.from(keyword).length >= 3
            const nameCondition = ftsUsable
                ? `f.file_rowid IN (SELECT rowid FROM files_fts WHERE files_fts MATCH ?)`
                : `f.storage_key LIKE ? ESCAPE '\\'`
            conditions.push(`(${nameCondition} OR EXISTS (
                SELECT 1 FROM album_file_tags ft
                JOIN album_tags t ON t.album_id = ft.album_id AND t.tag_id = ft.tag_id
                WHERE ft.album_id = f.album_id AND ft.file_id = f.file_id
                  AND (t.name LIKE ? ESCAPE '\\' OR t.display_name LIKE ? ESCAPE '\\')
            ))`)
            filterParams.push(
                ftsUsable ? `"${keyword.replaceAll('"', '""')}"` : pattern,
                pattern,
                pattern,
            )
        }
        if (pixivOnly) {
            conditions.push("f.storage_key GLOB '*[0-9]_p[0-9]*'")
        }
        const totalKey = `${String(album.album_id)}|${conditions.join(';')}|${filterParams.join(',')}`
        const totalSignature = `${String(getAlbumStoreRevision(album.album_id))}:${String(getAlbumTagRevision(album.album_id))}:${revision ?? ''}`
        total += readLibraryTotal(
            database,
            totalKey,
            totalSignature,
            revision !== undefined,
            () => {
                const totalRow = store
                    .prepare(
                        `SELECT COUNT(*) AS total ${fromSql} WHERE ${conditions.join(' AND ')}`,
                    )
                    .get(...filterParams) as { total: number } | undefined
                return Number(totalRow?.total ?? 0)
            },
        )
        const pageConditions = [...conditions]
        const pageParams: Array<string | number> = [...filterParams]
        if (cursor) {
            pageConditions.push(
                `(f.sort_at < ? OR (f.sort_at = ? AND (? < ? OR (? = ? AND f.file_id < ?))))`,
            )
            pageParams.push(
                cursor.value,
                cursor.value,
                album.album_id,
                cursor.albumId,
                album.album_id,
                cursor.albumId,
                cursor.seq,
            )
        }
        const rows = store
            .prepare(
                `SELECT f.album_id AS album_id, f.file_id AS file_id, f.storage_key AS storage_key,
                        f.kind AS kind, f.size AS size, f.added_at AS added_at,
                        f.favorite AS favorite, f.deleted_at AS deleted_at,
                        COALESCE(e.width, 0) AS width, COALESCE(e.height, 0) AS height,
                        e.taken_at AS taken_at
                 ${fromSql}
                 WHERE ${pageConditions.join(' AND ')}
                 ORDER BY f.sort_at DESC, f.file_id DESC
                 LIMIT ?`,
            )
            .all(...pageParams, limit + 1) as Record<string, unknown>[]
        for (const row of rows) {
            const asset = listAssetRowFromSql(row)
            candidates.push({ row: asset, value: asset.taken_at ?? asset.added_at })
        }
    }
    candidates.sort(
        (left, right) =>
            right.value - left.value ||
            right.row.album_id - left.row.album_id ||
            right.row.file_id - left.row.file_id,
    )
    const sliced = candidates.slice(0, limit + 1)
    const page = sliced.slice(0, limit)
    const last = page.at(-1)
    return {
        rows: page.map((entry) => entry.row),
        total,
        nextCursor:
            sliced.length > limit && last
                ? `${LIBRARY_CURSOR_VERSION}:${String(last.value)}:${String(last.row.album_id)}:${String(last.row.file_id)}`
                : null,
    }
}

/** 单册资产列表查询参数（已由路由校验并解码游标）。 */
export interface AlbumAssetsQueryParams {
    /** 相册 ID */
    readonly albumId: number
    /** 单页数量 */
    readonly limit: number
    /** 偏移量；与游标互斥 */
    readonly offset?: number
    /** 是否查看回收站 */
    readonly trash: boolean
    /** 仅收藏 */
    readonly favoriteOnly: boolean
    /** 已校验的相册内标签 ID 列表；语义为同时命中（AND） */
    readonly tagIds: readonly number[]
    /** 已裁剪的原始关键词；空串表示不过滤 */
    readonly keyword: string
    /** 排序字段 */
    readonly sort: 'takenAt' | 'addedAt' | 'seq'
    /** 是否升序 */
    readonly ascending: boolean
    /** 已解码的游标；null 表示第一页 */
    readonly cursor: { readonly time: number; readonly seq: number } | null
    /** 主线程写代次令牌，用于跨线程失效总数缓存 */
    readonly revision?: string
}

/** 单册资产列表查询结果。 */
export interface AlbumAssetsQueryResult {
    /** 当前页精简行 */
    readonly rows: AssetListRow[]
    /** 筛选后总数 */
    readonly total: number
    /** 下一页游标；没有更多时为 null */
    readonly nextCursor: string | null
}

/**
 * 执行单册资产列表查询：筛选、排序、游标与分页全部下推 SQL。
 *
 * 该函数只读，可在主线程内联调用，也可交给查询 worker 执行；
 * 大相册上复杂的标签/关键词筛选不再阻塞主线程事件循环。
 *
 * @param database 应用数据库（只读使用）
 * @param params 已解析的查询参数
 * @returns 当前页精简行、总数与下一页游标
 */
export function queryAlbumAssets(
    database: AppDatabase,
    params: AlbumAssetsQueryParams,
): AlbumAssetsQueryResult {
    const { albumId, limit, offset, trash, favoriteOnly, tagIds, sort, ascending } = params
    const store = openAlbumStore(database, albumId)
    const keywordRaw = params.keyword.trim()
    const keyword = keywordRaw.toLowerCase()
    const directionSql = ascending ? 'ASC' : 'DESC'
    const operatorSql = ascending ? '>' : '<'
    const orderExpr = sort === 'addedAt' ? 'f.added_at' : sort === 'seq' ? 'f.file_id' : 'f.sort_at'
    const fromSql = `FROM album_files f
        LEFT JOIN album_file_exts e ON e.album_id = f.album_id AND e.file_id = f.file_id`
    const conditions = [
        'f.album_id = ?',
        trash ? 'f.deleted_at IS NOT NULL' : 'f.deleted_at IS NULL',
    ]
    const filterParams: Array<string | number> = [store.albumId]
    if (favoriteOnly) {
        conditions.push('f.favorite = 1')
    }
    if (tagIds.length > 0) {
        const placeholders = tagIds.map(() => '?').join(', ')
        conditions.push(`f.file_id IN (
            SELECT ft.file_id FROM album_file_tags ft
            WHERE ft.album_id = f.album_id AND ft.tag_id IN (${placeholders})
            GROUP BY ft.file_id HAVING COUNT(DISTINCT ft.tag_id) = ?
        )`)
        filterParams.push(...tagIds, tagIds.length)
    }
    if (keyword.length > 0) {
        const pattern = `%${escapeLike(keyword)}%`
        const ftsUsable = Array.from(keywordRaw).length >= 3
        const nameCondition = ftsUsable
            ? `f.file_rowid IN (SELECT rowid FROM files_fts WHERE files_fts MATCH ?)`
            : `f.storage_key LIKE ? ESCAPE '\\'`
        conditions.push(`(${nameCondition} OR EXISTS (
            SELECT 1 FROM album_file_tags ft
            JOIN album_tags t ON t.album_id = ft.album_id AND t.tag_id = ft.tag_id
            WHERE ft.album_id = f.album_id AND ft.file_id = f.file_id
              AND (t.name LIKE ? ESCAPE '\\' OR t.display_name LIKE ? ESCAPE '\\')
        ))`)
        filterParams.push(
            ftsUsable ? `"${keywordRaw.replaceAll('"', '""')}"` : pattern,
            pattern,
            pattern,
        )
    }
    const totalKey = `${String(albumId)}|${conditions.join(';')}|${filterParams.join(',')}`
    const totalSignature = `${String(getAlbumStoreRevision(albumId))}:${String(getAlbumTagRevision(albumId))}:${params.revision ?? ''}`
    const total = readLibraryTotal(
        database,
        totalKey,
        totalSignature,
        params.revision !== undefined,
        () => {
            const totalRow = store
                .prepare(`SELECT COUNT(*) AS total ${fromSql} WHERE ${conditions.join(' AND ')}`)
                .get(...filterParams) as { total: number } | undefined
            return Number(totalRow?.total ?? 0)
        },
    )
    const pageConditions = [...conditions]
    const pageParams: Array<string | number> = [...filterParams]
    if (params.cursor) {
        pageConditions.push(
            `(${orderExpr} ${operatorSql} ? OR (${orderExpr} = ? AND f.file_id ${operatorSql} ?))`,
        )
        pageParams.push(params.cursor.time, params.cursor.time, params.cursor.seq)
    }
    let pageSql = `SELECT f.album_id AS album_id, f.file_id AS file_id, f.storage_key AS storage_key,
        f.kind AS kind, f.size AS size, f.added_at AS added_at,
        f.favorite AS favorite, f.deleted_at AS deleted_at,
        COALESCE(e.width, 0) AS width, COALESCE(e.height, 0) AS height,
        e.taken_at AS taken_at ${fromSql}
        WHERE ${pageConditions.join(' AND ')}
        ORDER BY ${orderExpr} ${directionSql}, f.file_id ${directionSql}
        LIMIT ?`
    const pageParamsWithLimit: Array<string | number> = [...pageParams, limit + 1]
    if (offset !== undefined) {
        pageSql += ' OFFSET ?'
        pageParamsWithLimit.push(offset)
    }
    const idRows = store.prepare(pageSql).all(...pageParamsWithLimit) as Record<string, unknown>[]
    const page = idRows.slice(0, limit).map(listAssetRowFromSql)
    const last = page.at(-1)
    const sortValueOf = (file: AssetListRow): number =>
        sort === 'addedAt'
            ? file.added_at
            : sort === 'seq'
              ? file.file_id
              : (file.taken_at ?? file.added_at)
    return {
        rows: page,
        total,
        nextCursor:
            idRows.length > limit && last
                ? `${String(sortValueOf(last))}:${String(last.file_id)}`
                : null,
    }
}
