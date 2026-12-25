import type { AppDatabase } from '../../data/database'
import { toUnixSeconds } from '../../data/util/time'
import { attachTag, createOrGetTag, detachTag, normalizeTagKey } from '../../data/tags'

/** 一条作品标签：上游详情带来的，或用户手工添加的。 */
export interface PixivWorkTag {
    /** 标签原文 */
    readonly name: string
    /** 中文译名；没有译名时为空串 */
    readonly translatedName: string
    /** 来源 */
    readonly source: 'upstream' | 'custom'
}

/** 自定义标签写入的原始行。 */
interface CustomTagRow {
    /** 标签键，用于去重 */
    readonly tag_key: string
    /** 展示用原文 */
    readonly display_name: string
}

/**
 * 读取某件作品的上游标签。
 *
 * 上游标签只读本地缓存的作品详情，不联网；详情缺失时返回空数组。
 *
 * @param database 应用数据库
 * @param illustId 作品 ID
 * @returns 上游标签列表
 * @throws {Error} 数据库查询失败时抛出
 */
function readUpstreamTags(database: AppDatabase, illustId: string): PixivWorkTag[] {
    const row = database
        .prepare('SELECT tags_json, translated_tags_json FROM pixiv_illusts WHERE id = ?')
        .get(illustId) as
        { tags_json: string | null; translated_tags_json: string | null } | undefined
    if (!row) {
        return []
    }
    /** 解析 JSON 字符串数组；损坏时按空处理，避免一条坏数据拖垮标签面板。 */
    const parse = (raw: string | null): string[] => {
        if (raw === null) {
            return []
        }
        try {
            const parsed = JSON.parse(raw) as unknown
            return Array.isArray(parsed)
                ? parsed.filter((item): item is string => typeof item === 'string')
                : []
        } catch {
            return []
        }
    }
    const names = parse(row.tags_json)
    const translated = parse(row.translated_tags_json)
    return names.map((name, index) => ({
        name,
        translatedName: translated[index] ?? '',
        source: 'upstream' as const,
    }))
}

/**
 * 读取作品的自定义标签行。
 *
 * @param database 应用数据库
 * @param illustId 作品 ID
 * @returns 自定义标签行
 * @throws {Error} 数据库查询失败时抛出
 */
function readCustomTags(database: AppDatabase, illustId: string): CustomTagRow[] {
    return database
        .prepare(
            `SELECT tag_key, display_name FROM pixiv_custom_tags
             WHERE illust_id = ? ORDER BY created_at ASC, tag_key ASC`,
        )
        .all(illustId) as unknown as CustomTagRow[]
}

/**
 * 合并读取作品的上游标签与自定义标签。
 *
 * 自定义标签与上游标签重复时以上游为准，避免同一标签出现两次。
 *
 * @param database 应用数据库
 * @param illustId 作品 ID
 * @returns 上游标签在前、自定义标签在后的完整列表
 * @throws {Error} 数据库查询失败时抛出
 */
export function listPixivWorkTags(database: AppDatabase, illustId: string): PixivWorkTag[] {
    const upstream = readUpstreamTags(database, illustId)
    const seen = new Set(upstream.map((tag) => normalizeTagKey(tag.name)))
    const custom: PixivWorkTag[] = []
    for (const row of readCustomTags(database, illustId)) {
        if (seen.has(row.tag_key)) {
            continue
        }
        seen.add(row.tag_key)
        custom.push({ name: row.display_name, translatedName: '', source: 'custom' })
    }
    return [...upstream, ...custom]
}

/**
 * 整份覆盖作品的自定义标签。
 *
 * 上游标签不受影响；传入空数组表示清空。重复与空白标签就地丢弃。
 *
 * @param database 应用数据库
 * @param illustId 作品 ID
 * @param tags 自定义标签原文列表
 * @param now 写入时间戳（毫秒），默认当前时间
 * @returns 写入后的完整标签列表
 * @throws {Error} 数据库写入失败时抛出
 */
export function setPixivWorkTags(
    database: AppDatabase,
    illustId: string,
    tags: readonly string[],
    now: number = Date.now(),
): PixivWorkTag[] {
    const rows: CustomTagRow[] = []
    const seen = new Set<string>()
    for (const raw of tags) {
        const name = raw.trim()
        if (name.length === 0) {
            continue
        }
        const tagKey = normalizeTagKey(name)
        if (tagKey.length === 0 || seen.has(tagKey)) {
            continue
        }
        seen.add(tagKey)
        rows.push({ tag_key: tagKey, display_name: name })
    }
    const insert = database.prepare(
        `INSERT INTO pixiv_custom_tags (illust_id, tag_key, display_name, created_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(illust_id, tag_key) DO UPDATE SET display_name = excluded.display_name`,
    )
    const previous = readCustomTags(database, illustId)
    database.transaction(() => {
        database.prepare('DELETE FROM pixiv_custom_tags WHERE illust_id = ?').run(illustId)
        for (const row of rows) {
            insert.run(illustId, row.tag_key, row.display_name, toUnixSeconds(now))
        }
    })
    mirrorToGlobalTags(database, illustId, previous, rows, now)
    return listPixivWorkTags(database, illustId)
}

/**
 * 把作品自定义标签同步进全局标签体系。
 *
 * 自定义标签必须和普通标签是同一套东西：能在全局图库的标签页里看到、改名、合并，
 * 能按它筛选资产。这里保证标签定义进全局表，并把该作品在相册里的资产关联一并维护。
 *
 * @param database 应用数据库
 * @param illustId 作品 ID
 * @param rows 本次写入的自定义标签
 * @param now 当前时间
 * @returns 无
 * @throws {Error} 数据库写入失败时抛出
 */
function mirrorToGlobalTags(
    database: AppDatabase,
    illustId: string,
    previous: readonly CustomTagRow[],
    rows: readonly CustomTagRow[],
    now: number,
): void {
    const links = database
        .prepare('SELECT album_id, asset_seq FROM pixiv_links WHERE illust_id = ?')
        .all(illustId) as { album_id: string; asset_seq: number }[]
    if (links.length === 0) {
        // 没有本地资产也要让标签定义存在，标签页里才看得到它。
        for (const row of rows) {
            createOrGetTag(database, { name: row.display_name, origin: 'local', now })
        }
        return
    }
    for (const link of links) {
        const current = new Set(
            (
                database
                    .prepare('SELECT tag_id FROM asset_tags WHERE album_id = ? AND asset_seq = ?')
                    .all(link.album_id, link.asset_seq) as { tag_id: string }[]
            ).map((item) => item.tag_id),
        )
        const wanted = new Set<string>()
        for (const row of rows) {
            const tag = createOrGetTag(database, {
                albumId: link.album_id,
                name: row.display_name,
                origin: 'local',
                now,
            })
            wanted.add(tag.id)
            if (!current.has(tag.id)) {
                attachTag(database, link.album_id, link.asset_seq, tag.id, now)
            }
        }
        // 只解绑「本次被移除的自定义标签」：上游标签与 AI 标签不在这里动。
        for (const old of previous) {
            if (rows.some((row) => row.tag_key === old.tag_key)) {
                continue
            }
            const row = database
                .prepare('SELECT id FROM global_tags WHERE name_key = ?')
                .get(old.tag_key) as { id: string } | undefined
            if (row && current.has(row.id)) {
                detachTag(database, link.album_id, link.asset_seq, row.id)
            }
        }
    }
}
