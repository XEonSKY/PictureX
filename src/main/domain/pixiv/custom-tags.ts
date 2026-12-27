import type { AppDatabase } from '../../data/database'
import { attachTag, createOrGetTag, detachTag, normalizeTagKey } from '../../data/tags'
import { openAlbumStore } from '../../data/album/album-store'
import { listAlbumRecords, looseAlbumPath } from '../../data/album/registry'
import { localPagesOf } from './local-match'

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
    const rows = database
        .prepare(
            `SELECT t.tag AS tag, t.translated_name AS translated_name
             FROM main.pixiv_illust_tags AS it
             JOIN main.pixiv_tags AS t ON t.pixiv_tag_id = it.pixiv_tag_id
             WHERE it.illust_id = ?
             ORDER BY it.position ASC`,
        )
        .all(illustId) as { tag: string; translated_name: string | null }[]
    return rows.map((row) => ({
        name: row.tag,
        translatedName: row.translated_name ?? '',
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
    const row = database
        .prepare('SELECT value FROM app.kv WHERE key = ?')
        .get(`pixiv_custom_tags:${illustId}`) as { value: string | null } | undefined
    if (!row?.value) {
        return []
    }
    try {
        const parsed = JSON.parse(row.value) as unknown
        if (!Array.isArray(parsed)) {
            return []
        }
        return parsed
            .filter(
                (item): item is CustomTagRow =>
                    typeof item === 'object' &&
                    item !== null &&
                    typeof (item as CustomTagRow).tag_key === 'string' &&
                    typeof (item as CustomTagRow).display_name === 'string',
            )
            .map((item) => ({ tag_key: item.tag_key, display_name: item.display_name }))
    } catch {
        return []
    }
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
    const previous = readCustomTags(database, illustId)
    // 先完成相册标签镜像，再提交自定义标签清单：镜像失败时清单仍保持旧值，
    // 重试可幂等补齐，不会出现“清单已变、资产绑定还是旧标签”的持久分裂。
    mirrorToGlobalTags(database, illustId, previous, rows, now)
    database.transaction(() => {
        database
            .prepare('INSERT OR REPLACE INTO app.kv (key, value) VALUES (?, ?)')
            .run(`pixiv_custom_tags:${illustId}`, JSON.stringify(rows))
    })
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
    // 本地命中改为按文件名解析的索引，不再有相册级链接表。
    const links = [...localPagesOf(database, illustId).values()].map((match) => ({
        album_id: match.albumId,
        asset_seq: match.seq,
    }))
    const upstreamKeys = new Set(
        readUpstreamTags(database, illustId).map((tag) => normalizeTagKey(tag.name)),
    )
    if (links.length === 0) {
        const owner = listAlbumRecords(database).find((album) => album.path === looseAlbumPath)
        if (owner) {
            for (const row of rows) {
                createOrGetTag(database, {
                    albumId: owner.album_id,
                    name: row.display_name,
                    origin: 'local',
                    now,
                })
            }
        }
        return
    }
    for (const link of links) {
        const albumId = Number(link.album_id)
        const store = openAlbumStore(database, albumId)
        const current = new Set(store.listFileTagIds(link.asset_seq))
        const wanted = new Set<string>()
        for (const row of rows) {
            const tag = createOrGetTag(database, {
                albumId,
                name: row.display_name,
                origin: 'local',
                now,
            })
            wanted.add(tag.id)
            if (!current.has(Number(tag.id.split(':')[1]))) {
                attachTag(database, albumId, link.asset_seq, tag.id)
            }
        }
        // 只解绑「本次被移除的自定义标签」：上游标签与 AI 标签不在这里动。
        for (const old of previous) {
            if (rows.some((row) => row.tag_key === old.tag_key)) {
                continue
            }
            if (upstreamKeys.has(old.tag_key)) {
                continue
            }
            const row = store.findTagByNameKey(old.tag_key)
            if (row && current.has(row.tag_id)) {
                detachTag(
                    database,
                    albumId,
                    link.asset_seq,
                    `${String(albumId)}:${String(row.tag_id)}`,
                )
            }
        }
    }
}
