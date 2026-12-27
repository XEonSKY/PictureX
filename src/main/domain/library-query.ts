import { basename } from 'node:path'
import type { AppDatabase } from '../data/database'
import { openAlbumStore, type AlbumFileRow } from '../data/album/album-store'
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
}

/** 全库图库单页查询结果。 */
export interface LibraryQueryResult {
    /** 当前页资产行（已按全局排序） */
    readonly rows: AlbumFileRow[]
    /** 过滤后的总行数 */
    readonly total: number
    /** 下一页游标；没有更多时为 null */
    readonly nextCursor: string | null
}

/**
 * 把 SQL 查询出的资产列还原为 AlbumFileRow，字段口径与 AlbumStore.listFiles 一致。
 *
 * @param row 查询行
 * @returns 资产行
 */
function albumFileRowFromSql(row: Record<string, unknown>): AlbumFileRow {
    const nullableNumber = (value: unknown): number | null =>
        value === null || value === undefined ? null : Number(value)
    const textOf = (value: unknown, fallback: string): string =>
        typeof value === 'string'
            ? value
            : typeof value === 'number' || typeof value === 'bigint'
              ? String(value)
              : fallback
    const nullableString = (value: unknown): string | null =>
        value === null || value === undefined ? null : textOf(value, '')
    const storageKey = textOf(row['storage_key'], '')
    return {
        album_id: Number(row['album_id']),
        file_id: Number(row['file_id']),
        storage_key: storageKey,
        filename: basename(storageKey.replaceAll('\\', '/')),
        mime: textOf(row['mime'], ''),
        kind: row['kind'] === 'video' ? 'video' : 'image',
        size: Number(row['size'] ?? 0),
        added_at: Number(row['added_at'] ?? 0),
        favorite: Number(row['favorite'] ?? 0),
        deleted_at: nullableNumber(row['deleted_at']),
        width: Number(row['width'] ?? 0),
        height: Number(row['height'] ?? 0),
        duration_ms: nullableNumber(row['duration_ms']),
        sha256: nullableString(row['sha256']),
        phash: nullableString(row['phash']),
        taken_at: nullableNumber(row['taken_at']),
        meta_json: textOf(row['meta_json'], '{}'),
    }
}

/**
 * 执行全库图库分页查询：跨相册 SQL 分页，每册只取自己的前 limit+1 条候选，
 * 再在内存里归并排序；关键词、Pixiv 文件名粗筛、标签与收藏全部下推 SQL。
 *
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
    const { limit, cursor, tagRefs, keyword, favoriteOnly, pixivOnly } = params
    interface LibraryEntry {
        readonly file: AlbumFileRow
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
        for (const tagId of refs) {
            conditions.push(`EXISTS (
                SELECT 1 FROM album_file_tags ft
                WHERE ft.album_id = f.album_id AND ft.file_id = f.file_id AND ft.tag_id = ?
            )`)
            filterParams.push(tagId)
        }
        if (keyword.length > 0) {
            const pattern = `%${escapeLike(keyword)}%`
            conditions.push(`(LOWER(f.storage_key) LIKE ? ESCAPE '\\' OR EXISTS (
                SELECT 1 FROM album_file_tags ft
                JOIN album_tags t ON t.album_id = ft.album_id AND t.tag_id = ft.tag_id
                WHERE ft.album_id = f.album_id AND ft.file_id = f.file_id
                  AND (LOWER(t.name) LIKE ? ESCAPE '\\' OR LOWER(t.display_name) LIKE ? ESCAPE '\\')
            ))`)
            filterParams.push(pattern, pattern, pattern)
        }
        if (pixivOnly) {
            conditions.push("f.storage_key GLOB '*[0-9]_p[0-9]*'")
        }
        const totalRow = store
            .prepare(`SELECT COUNT(*) AS total ${fromSql} WHERE ${conditions.join(' AND ')}`)
            .get(...filterParams) as { total: number } | undefined
        total += Number(totalRow?.total ?? 0)
        const pageConditions = [...conditions]
        const pageParams: Array<string | number> = [...filterParams]
        if (cursor) {
            pageConditions.push(
                `(COALESCE(e.taken_at, f.added_at) < ? OR (COALESCE(e.taken_at, f.added_at) = ? AND (? < ? OR (? = ? AND f.file_id < ?))))`,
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
                        f.mime AS mime, f.kind AS kind, f.size AS size, f.added_at AS added_at,
                        f.favorite AS favorite, f.deleted_at AS deleted_at,
                        COALESCE(e.width, 0) AS width, COALESCE(e.height, 0) AS height,
                        e.duration_ms AS duration_ms, e.sha256 AS sha256, e.phash AS phash,
                        e.taken_at AS taken_at, COALESCE(e.meta_json, '{}') AS meta_json
                 ${fromSql}
                 WHERE ${pageConditions.join(' AND ')}
                 ORDER BY COALESCE(e.taken_at, f.added_at) DESC, f.file_id DESC
                 LIMIT ?`,
            )
            .all(...pageParams, limit + 1) as Record<string, unknown>[]
        for (const row of rows) {
            const file = albumFileRowFromSql(row)
            candidates.push({ file, value: file.taken_at ?? file.added_at })
        }
    }
    candidates.sort(
        (left, right) =>
            right.value - left.value ||
            right.file.album_id - left.file.album_id ||
            right.file.file_id - left.file.file_id,
    )
    const sliced = candidates.slice(0, limit + 1)
    const page = sliced.slice(0, limit)
    const last = page.at(-1)
    return {
        rows: page.map((entry) => entry.file),
        total,
        nextCursor:
            sliced.length > limit && last
                ? `${LIBRARY_CURSOR_VERSION}:${String(last.value)}:${String(last.file.album_id)}:${String(last.file.file_id)}`
                : null,
    }
}
