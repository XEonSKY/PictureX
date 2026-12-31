import type { AppDatabase } from '../database'
import { findTagIdsByPinyin, hasAsciiLetters } from './pinyin'
import { listGlobalTags, listTags, type TagRow, type TagStatsOptions } from './tags'

/** 标签排序方式。 */
type TagSort = 'count' | 'name' | 'recent'

/** 标签查询条件。 */
export interface TagQuery {
    readonly search?: string | null
    readonly sort?: TagSort
    readonly limit?: number
    readonly cursor?: string | null
    readonly albumId?: number | null
}

/** 标签分页结果。 */
export interface TagPage {
    readonly items: TagRow[]
    readonly total: number
    readonly nextCursor: string | null
}

const DEFAULT_LIMIT = 60
const MAX_LIMIT = 512

/**
 * 编码标签游标。
 *
 * @param row 当前行
 * @param sort 排序方式
 * @returns 游标字符串
 */
function encodeCursor(row: TagRow, sort: TagSort): string {
    const payload =
        sort === 'name'
            ? [row.nameKey, row.id]
            : sort === 'recent'
              ? [row.updatedAt, row.nameKey, row.id]
              : [row.assetCount, row.nameKey, row.id]
    return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
}

/**
 * 解码标签游标。
 *
 * @param cursor 游标字符串
 * @param sort 排序方式
 * @returns 游标字段；非法返回 null
 */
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
 * 判断标签是否排在游标之后。
 *
 * @param row 候选行
 * @param decoded 游标字段
 * @param sort 排序方式
 * @returns 应包含在下一页时为 true
 */
function afterCursor(row: TagRow, decoded: (string | number)[], sort: TagSort): boolean {
    if (sort === 'name') {
        const nameKey = String(decoded[0])
        const id = String(decoded[1])
        return row.nameKey > nameKey || (row.nameKey === nameKey && row.id > id)
    }
    if (sort === 'recent') {
        const updatedAt = Number(decoded[0])
        const nameKey = String(decoded[1])
        const id = String(decoded[2])
        return (
            row.updatedAt < updatedAt ||
            (row.updatedAt === updatedAt &&
                (row.nameKey > nameKey || (row.nameKey === nameKey && row.id > id)))
        )
    }
    const count = Number(decoded[0])
    const nameKey = String(decoded[1])
    const id = String(decoded[2])
    return (
        row.assetCount < count ||
        (row.assetCount === count &&
            (row.nameKey > nameKey || (row.nameKey === nameKey && row.id > id)))
    )
}

/**
 * 分页查询标签（读取相册标签计数缓存后归并排序）。
 *
 * @param database 应用数据库
 * @param query 查询条件
 * @param options 缓存选项（主线程令牌，使 worker 侧缓存随主线程写入失效）
 * @returns 标签分页
 * @throws {RangeError} 游标损坏时抛出
 */
export async function queryTags(
    database: AppDatabase,
    query: TagQuery = {},
    options?: TagStatsOptions,
): Promise<TagPage> {
    const sort: TagSort = query.sort ?? 'count'
    const limit = Math.min(MAX_LIMIT, Math.max(1, query.limit ?? DEFAULT_LIMIT))
    const keyword = (query.search ?? '').trim().toLowerCase()
    const albumId = query.albumId ?? null
    let tags =
        albumId === null ? listGlobalTags(database, options) : listTags(database, albumId, options)
    if (keyword.length > 0) {
        const pinyinIds = hasAsciiLetters(keyword)
            ? new Set(await findTagIdsByPinyin(tags, keyword))
            : new Set<string>()
        tags = tags.filter(
            (tag) =>
                tag.name.toLowerCase().includes(keyword) ||
                tag.displayName.toLowerCase().includes(keyword) ||
                pinyinIds.has(tag.id),
        )
    }
    tags.sort((left, right) => {
        if (sort === 'name') {
            return left.nameKey.localeCompare(right.nameKey) || left.id.localeCompare(right.id)
        }
        if (sort === 'recent') {
            return (
                right.updatedAt - left.updatedAt ||
                left.nameKey.localeCompare(right.nameKey) ||
                left.id.localeCompare(right.id)
            )
        }
        return (
            right.assetCount - left.assetCount ||
            left.nameKey.localeCompare(right.nameKey) ||
            left.id.localeCompare(right.id)
        )
    })
    const total = tags.length
    let decoded: (string | number)[] | null = null
    if (query.cursor !== null && query.cursor !== undefined && query.cursor.length > 0) {
        decoded = decodeCursor(query.cursor, sort)
        if (!decoded) {
            throw new RangeError('标签游标格式不正确')
        }
        const cursorValues = decoded
        tags = tags.filter((tag) => afterCursor(tag, cursorValues, sort))
    }
    const page = tags.slice(0, limit)
    const last = page.at(-1)
    return {
        items: page,
        total,
        nextCursor: tags.length > limit && last ? encodeCursor(last, sort) : null,
    }
}
