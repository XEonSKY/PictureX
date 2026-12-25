import type { AppDatabase } from '../database'
import { toUnixSeconds } from '../util/time'
import { findTagIdsByPinyin, hasAsciiLetters } from './pinyin'
import { toTagRow, type RawTagRow, type TagRow } from './tags'

/** 标签排序方式。 */
type TagSort = 'count' | 'name' | 'recent'

/** 标签查询条件。 */
export interface TagQuery {
    readonly search?: string | null
    readonly sort?: TagSort
    readonly limit?: number
    readonly cursor?: string | null
    readonly albumId?: string | null
}

/** 标签分页结果。 */
export interface TagPage {
    readonly items: TagRow[]
    readonly total: number
    readonly nextCursor: string | null
}

const DEFAULT_LIMIT = 60
const MAX_LIMIT = 512

function orderColumns(sort: TagSort): { primary: string; secondary: string; direction: string } {
    if (sort === 'name') {
        return { primary: 'g.name_key', secondary: 'g.id', direction: 'ASC' }
    }
    if (sort === 'recent') {
        return { primary: 'g.updated_at', secondary: 'g.name_key', direction: 'DESC' }
    }
    return { primary: 'asset_count', secondary: 'g.name_key', direction: 'DESC' }
}

function encodeCursor(row: TagRow, sort: TagSort): string {
    const payload =
        sort === 'name'
            ? [row.nameKey, row.id]
            : sort === 'recent'
              ? [row.updatedAt, row.nameKey, row.id]
              : [row.assetCount, row.nameKey, row.id]
    return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
}

function decodeCursor(cursor: string, sort: TagSort): (string | number)[] | null {
    try {
        const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown
        if (!Array.isArray(parsed)) {
            return null
        }
        const expected = sort === 'name' ? 2 : 3
        if (parsed.length !== expected) {
            return null
        }
        const valid = parsed.every((item) => typeof item === 'string' || typeof item === 'number')
        return valid ? (parsed as (string | number)[]) : null
    } catch {
        return null
    }
}

/**
 * 分页查询标签：搜索、排序与游标都在 SQL 里完成。
 *
 * @param database 应用数据库
 * @param query 查询条件
 * @returns 标签分页
 * @throws {RangeError} 游标损坏时抛出
 */
export function queryTags(database: AppDatabase, query: TagQuery = {}): TagPage {
    const sort: TagSort = query.sort ?? 'count'
    const limit = Math.min(MAX_LIMIT, Math.max(1, query.limit ?? DEFAULT_LIMIT))
    const keyword = (query.search ?? '').trim()
    const albumId = query.albumId ?? null
    const order = orderColumns(sort)

    const conditions: string[] = []
    const params: (string | number)[] = []
    const albumParams: (string | number)[] = []
    if (albumId !== null) {
        conditions.push('c.album_id = ?')
        albumParams.push(albumId)
    }
    if (keyword.length > 0) {
        const escaped = keyword.replace(/[\\%_]/g, (ch) => '\\' + ch)
        const like = '%' + escaped + '%'
        if (hasAsciiLetters(keyword)) {
            // 拼音/首字母命中与原名 LIKE 取并集：输入 yuanshen 也能找到「原神」。
            const ids = findTagIdsByPinyin(database, keyword)
            if (ids.length > 0) {
                const placeholders = ids.map(() => '?').join(', ')
                conditions.push(
                    `(g.name LIKE ? ESCAPE '\\' OR g.display_name LIKE ? ESCAPE '\\' OR g.id IN (${placeholders}))`,
                )
                params.push(like, like, ...ids)
            } else {
                conditions.push("(g.name LIKE ? ESCAPE '\\' OR g.display_name LIKE ? ESCAPE '\\')")
                params.push(like, like)
            }
        } else {
            conditions.push("(g.name LIKE ? ESCAPE '\\' OR g.display_name LIKE ? ESCAPE '\\')")
            params.push(like, like)
        }
    }
    const cursor = query.cursor ?? null
    const baseConditions = [...conditions]
    const baseParams = [...params]
    if (cursor !== null && cursor.length > 0) {
        const decoded = decodeCursor(cursor, sort)
        if (!decoded) {
            throw new RangeError('标签游标格式不正确')
        }
        if (sort === 'name') {
            conditions.push('(g.name_key > ? OR (g.name_key = ? AND g.id > ?))')
            params.push(String(decoded[0]), String(decoded[0]), String(decoded[1]))
        } else if (sort === 'recent') {
            conditions.push(
                '(g.updated_at < ? OR (g.updated_at = ? AND (g.name_key > ? OR (g.name_key = ? AND g.id > ?))))',
            )
            params.push(
                toUnixSeconds(Number(decoded[0])),
                toUnixSeconds(Number(decoded[0])),
                String(decoded[1]),
                String(decoded[1]),
                String(decoded[2]),
            )
        } else {
            conditions.push(
                '(COALESCE(c.assets, 0) < ? OR (COALESCE(c.assets, 0) = ? AND (g.name_key > ? OR (g.name_key = ? AND g.id > ?))))',
            )
            params.push(
                Number(decoded[0]),
                Number(decoded[0]),
                String(decoded[1]),
                String(decoded[1]),
                String(decoded[2]),
            )
        }
    }
    const where = conditions.length > 0 ? 'WHERE ' + conditions.join(' AND ') : ''
    const from =
        albumId === null
            ? 'global_tags AS g LEFT JOIN tag_counts AS c ON c.tag_id = g.id'
            : 'tag_album_counts AS c JOIN global_tags AS g ON g.id = c.tag_id'
    const select = 'SELECT g.*, COALESCE(c.assets, 0) AS asset_count FROM ' + from
    const countWhere = baseConditions.length > 0 ? 'WHERE ' + baseConditions.join(' AND ') : ''
    const countRow = database
        .prepare('SELECT COUNT(*) AS count FROM ' + from + ' ' + countWhere)
        .get(...albumParams, ...baseParams) as { count: number } | undefined
    const orderBy =
        ' ORDER BY ' +
        order.primary +
        ' ' +
        order.direction +
        ', ' +
        order.secondary +
        ' ASC, g.id ASC'
    const rows = database
        .prepare(select + ' ' + where + orderBy + ' LIMIT ?')
        .all(...albumParams, ...params, limit + 1) as unknown as RawTagRow[]
    const page = rows.slice(0, limit).map(toTagRow)
    // total 是满足当前筛选条件的标签总数（不受游标影响），列表分页仍由 LIMIT+1 判断是否还有下一页。
    const last = page.at(-1)
    return {
        items: page,
        total: countRow?.count ?? page.length,
        nextCursor: rows.length > limit && last ? encodeCursor(last, sort) : null,
    }
}
