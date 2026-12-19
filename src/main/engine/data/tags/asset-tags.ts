import type { AppDatabase } from '../database'
import {
    attachTag,
    createOrGetTag,
    detachTag,
    normalizeTagKey,
    syncAlbumTagCache,
    syncTagDisplayNameKeys,
    toTagRow,
    type RawTagRow,
    type TagRow,
} from './tags'
import { parseDisplayNames } from './display-key'

/**
 * 查询资产已绑定的标签，按资产数降序排列。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param seq 资产序号
 * @returns 该资产的标签行，无标签时返回空数组
 * @throws {Error} 底层数据库查询失败时抛出
 */
export function getAssetTags(database: AppDatabase, albumId: string, seq: number): TagRow[] {
    const rows = database
        .prepare(
            `SELECT g.*, COALESCE(c.assets, 0) AS asset_count
             FROM asset_tags AS link
             JOIN global_tags AS g ON g.id = link.tag_id
             LEFT JOIN tag_counts AS c ON c.tag_id = g.id
             WHERE link.album_id = ? AND link.asset_seq = ?
             ORDER BY g.name_key ASC`,
        )
        .all(albumId, seq) as unknown as RawTagRow[]
    return rows.map(toTagRow)
}

/**
 * 列出资产已绑定的标签 ID。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param seq 资产序号
 * @returns 标签 ID 列表，按绑定时间升序，无绑定时返回空数组
 * @throws {Error} 底层数据库查询失败时抛出
 */
export function listAssetTagIds(database: AppDatabase, albumId: string, seq: number): string[] {
    const rows = database
        .prepare(
            `SELECT tag_id FROM asset_tags
             WHERE album_id = ? AND asset_seq = ?
             ORDER BY created_at ASC, tag_id ASC`,
        )
        .all(albumId, seq) as unknown as { tag_id: string }[]
    return rows.map((row) => row.tag_id)
}

/**
 * 把标签名批量解析为标签 ID：同名标签整批只解析一次。
 *
 * 批量打标签时逐个资产调用 `createOrGetTag` 会让「按名查找/创建」重复上千次，
 * 这里先在批开始前解析成 ID，后续按 ID 写入绑定。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param names 标签名列表，重复名称会被合并
 * @param now 当前时间
 * @returns 去重后的标签 ID，顺序与首次出现顺序一致
 * @throws {RangeError} 标签名称为空时抛出
 */
export function resolveTagIds(
    database: AppDatabase,
    albumId: string,
    names: readonly string[],
    now: number = Date.now(),
): string[] {
    const ids: string[] = []
    const seen = new Set<string>()
    for (const name of names) {
        const tag = createOrGetTag(database, { albumId, name, origin: 'local', now })
        if (seen.has(tag.id)) {
            continue
        }
        seen.add(tag.id)
        ids.push(tag.id)
    }
    return ids
}

/**
 * 覆盖式设置资产标签（按 ID）。
 *
 * 与 {@link applyAssetTags} 语义相同，只是标签已由调用方解析为 ID，
 * 且不回头读取标签行——批量写入时每条资产的读回都是多余的。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param seq 资产序号
 * @param tagIds 目标标签 ID
 * @param now 当前时间
 * @returns 无
 */
export function applyAssetTagIds(
    database: AppDatabase,
    albumId: string,
    seq: number,
    tagIds: readonly string[],
    now: number = Date.now(),
): void {
    const targetIds = new Set(tagIds)
    const existingIds = new Set(listAssetTagIds(database, albumId, seq))
    for (const tagId of targetIds) {
        if (!existingIds.has(tagId)) {
            attachTag(database, albumId, seq, tagId, now)
        }
    }
    for (const tagId of existingIds) {
        if (!targetIds.has(tagId)) {
            detachTag(database, albumId, seq, tagId)
        }
    }
}

/**
 * 合并式写入资产标签（按 ID）：只新增绑定，绝不解绑既有绑定。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param seq 资产序号
 * @param tagIds 需要新增的标签 ID
 * @param now 当前时间
 * @returns 无
 */
export function mergeAssetTagIds(
    database: AppDatabase,
    albumId: string,
    seq: number,
    tagIds: readonly string[],
    now: number = Date.now(),
): void {
    for (const tagId of tagIds) {
        // 已绑定同一标签时 attachTag 是幂等的，不会重复计数。
        attachTag(database, albumId, seq, tagId, now)
    }
}

/**
 * 从资产上移除指定标签（按 ID）：不存在或未绑定的直接忽略。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param seq 资产序号
 * @param tagIds 要移除的标签 ID
 * @returns 无
 */
export function removeAssetTagIds(
    database: AppDatabase,
    albumId: string,
    seq: number,
    tagIds: readonly string[],
): void {
    if (tagIds.length === 0) {
        return
    }
    const target = new Set(tagIds)
    for (const tagId of listAssetTagIds(database, albumId, seq)) {
        if (target.has(tagId)) {
            detachTag(database, albumId, seq, tagId)
        }
    }
}

/**
 * 覆盖式设置资产标签：复用或创建标签后按目标集合增量增删绑定。
 * 目标集合之外的绑定会被解除（含用户手打与 AI 标签）；只补上游标签用 {@link mergeAssetTags}。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param seq 资产序号
 * @param names 目标标签名列表，重复名称会被合并
 * @param now 当前时间
 * @returns 设置完成后该资产的标签行
 * @throws {RangeError} 标签名称为空时抛出
 */
export function applyAssetTags(
    database: AppDatabase,
    albumId: string,
    seq: number,
    names: string[],
    now: number = Date.now(),
): TagRow[] {
    applyAssetTagIds(database, albumId, seq, resolveTagIds(database, albumId, names, now), now)
    return getAssetTags(database, albumId, seq)
}

/**
 * 合并式写入资产标签：只新增绑定，绝不解绑既有绑定。
 * 用户手打、AI 与更早同步来的标签都会保留；覆盖写入用 {@link applyAssetTags}。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param seq 资产序号
 * @param names 需要新增的标签名列表，允许为空数组
 * @param now 当前时间
 * @returns 合并后该资产的标签行
 * @throws {RangeError} 标签名称为空时抛出
 */
export function mergeAssetTags(
    database: AppDatabase,
    albumId: string,
    seq: number,
    names: string[],
    now: number = Date.now(),
): TagRow[] {
    mergeAssetTagIds(database, albumId, seq, resolveTagIds(database, albumId, names, now), now)
    return getAssetTags(database, albumId, seq)
}

/**
 * 从资产上移除指定名称的标签；不存在或未绑定的标签直接忽略。
 *
 * 只解绑、不删除标签本身，标签仍留在全局标签库里。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param seq 资产序号
 * @param names 要移除的标签名列表
 * @returns 移除后该资产的标签行
 */
export function removeAssetTags(
    database: AppDatabase,
    albumId: string,
    seq: number,
    names: string[],
): TagRow[] {
    if (names.length === 0) {
        return getAssetTags(database, albumId, seq)
    }
    const target = new Set(names)
    for (const tag of getAssetTags(database, albumId, seq)) {
        if (target.has(tag.name)) {
            detachTag(database, albumId, seq, tag.id)
        }
    }
    return getAssetTags(database, albumId, seq)
}

/** 相册内重命名标签的结果。 */
export interface AlbumTagRenameResult {
    /** 重命名后本相册使用的标签 */
    readonly tag: TagRow
    /** 改写的资产绑定数 */
    readonly moved: number
    /** 原标签在全库已无引用并被删除 */
    readonly deletedSource: boolean
}

/** 相册内删除标签的结果。 */
export interface AlbumTagDeleteResult {
    /** 被删除的标签 ID */
    readonly id: string
    /** 解除的资产绑定数 */
    readonly removed: number
    /** 标签在全库已无引用并被删除时为 true */
    readonly deleted: boolean
}

/**
 * 在相册内重命名标签：只把本相册的绑定改到新标签，其它相册不受影响。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param tagId 原标签 ID
 * @param displayName 新显示名
 * @param now 当前时间
 * @returns 新标签、改写数量与原标签删除标记；标签不存在时返回 null
 * @throws {RangeError} 新标签名为空时抛出
 */
export function renameAlbumTag(
    database: AppDatabase,
    albumId: string,
    tagId: string,
    displayName: string,
    now: number = Date.now(),
): AlbumTagRenameResult | null {
    return database.transaction(() => {
        const source = database
            .prepare('SELECT id, name_key FROM global_tags WHERE id = ?')
            .get(tagId) as { id: string; name_key: string } | undefined
        if (!source) {
            return null
        }
        const name = displayName.trim()
        if (name.length === 0) {
            throw new RangeError('标签名不能为空')
        }
        // 归一化后仍是同一个键：显示名无法在相册内单独改变，直接返回当前标签。
        if (normalizeTagKey(name) === source.name_key) {
            const row = database
                .prepare(
                    `SELECT g.*, (SELECT COUNT(*) FROM asset_tags c
                        WHERE c.album_id = ? AND c.tag_id = g.id) AS asset_count
                     FROM global_tags g WHERE g.id = ?`,
                )
                .get(albumId, tagId) as unknown as RawTagRow
            return { tag: toTagRow(row), moved: 0, deletedSource: false }
        }

        const target = createOrGetTag(database, {
            albumId,
            name,
            displayName: name,
            origin: 'local',
            now,
        })
        const moved = Number(
            database
                .prepare(
                    `INSERT OR IGNORE INTO asset_tags (album_id, asset_seq, tag_id, created_at)
                     SELECT album_id, asset_seq, ?, created_at FROM asset_tags
                     WHERE album_id = ? AND tag_id = ?`,
                )
                .run(target.id, albumId, tagId).changes,
        )
        database
            .prepare('DELETE FROM asset_tags WHERE album_id = ? AND tag_id = ?')
            .run(albumId, tagId)
        database.prepare('DELETE FROM tags WHERE album_id = ? AND id = ?').run(albumId, tagId)

        const remaining = database
            .prepare('SELECT COUNT(*) AS total FROM asset_tags WHERE tag_id = ?')
            .get(tagId) as { total: number }
        let deletedSource = false
        if (remaining.total === 0) {
            deletedSource = deleteTag(database, tagId, now)
        }
        syncAlbumTagCache(database, albumId, now)
        const updated = createOrGetTag(database, {
            albumId,
            name: target.name,
            displayName: target.displayName,
            origin: target.origin,
            now,
        })
        return { tag: updated, moved, deletedSource }
    })
}

/**
 * 在相册内删除标签：只解除本相册的绑定，全库无引用时删除标签定义。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param tagId 标签 ID
 * @param now 当前时间
 * @returns 删除结果；标签不存在时返回 null
 */
export function deleteAlbumTag(
    database: AppDatabase,
    albumId: string,
    tagId: string,
    now: number = Date.now(),
): AlbumTagDeleteResult | null {
    return database.transaction(() => {
        const existing = database.prepare('SELECT id FROM global_tags WHERE id = ?').get(tagId) as
            { id: string } | undefined
        if (!existing) {
            return null
        }
        const removed = Number(
            database
                .prepare('DELETE FROM asset_tags WHERE album_id = ? AND tag_id = ?')
                .run(albumId, tagId).changes,
        )
        database.prepare('DELETE FROM tags WHERE album_id = ? AND id = ?').run(albumId, tagId)
        database
            .prepare('DELETE FROM tag_album_counts WHERE album_id = ? AND tag_id = ?')
            .run(albumId, tagId)
        syncAlbumTagCache(database, albumId, now)
        const remaining = database
            .prepare('SELECT COUNT(*) AS total FROM asset_tags WHERE tag_id = ?')
            .get(tagId) as { total: number }
        const deleted = remaining.total === 0 ? deleteTag(database, tagId, now) : false
        return { id: tagId, removed, deleted }
    })
}

/**
 * 删除全局标签及其在所有相册中的资产绑定。
 *
 * @param database 应用数据库
 * @param tagId 标签 ID
 * @param now 当前时间
 * @returns 标签存在并删除时返回 true，不存在返回 false
 * @throws {Error} 底层数据库写入失败时抛出
 */
export function deleteTag(database: AppDatabase, tagId: string, now: number = Date.now()): boolean {
    return database.transaction(() => {
        const existing = database.prepare('SELECT id FROM global_tags WHERE id = ?').get(tagId) as
            { id: string } | undefined
        if (!existing) {
            return false
        }
        const albums = database
            .prepare('SELECT DISTINCT album_id FROM asset_tags WHERE tag_id = ?')
            .all(tagId) as { album_id: string }[]
        const cacheAlbums = database
            .prepare('SELECT DISTINCT album_id FROM tags WHERE id = ?')
            .all(tagId) as { album_id: string }[]
        database.prepare('DELETE FROM asset_tags WHERE tag_id = ?').run(tagId)
        database.prepare('DELETE FROM tags WHERE id = ?').run(tagId)
        database.prepare('DELETE FROM global_tags WHERE id = ?').run(tagId)
        // 触发器只在 asset_tags 变更时改计数，标签删除后 tag_counts / tag_album_counts 仍留孤儿行（ENG-12）。
        database.prepare('DELETE FROM tag_counts WHERE tag_id = ?').run(tagId)
        database.prepare('DELETE FROM tag_album_counts WHERE tag_id = ?').run(tagId)
        for (const row of [...albums, ...cacheAlbums]) {
            syncAlbumTagCache(database, row.album_id, now)
        }
        return true
    })
}

/**
 * 重命名全局标签的显示名。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID，用于刷新缓存
 * @param tagId 标签 ID
 * @param displayName 新的显示名
 * @param now 当前时间
 * @returns 更新后的标签行，标签不存在时返回 null
 * @throws {Error} 底层数据库写入失败时抛出
 */
export function renameTag(
    database: AppDatabase,
    tagId: string,
    displayName: string,
    now: number = Date.now(),
): TagRow | null {
    return database.transaction(() => {
        const existing = database.prepare('SELECT * FROM global_tags WHERE id = ?').get(tagId) as
            RawTagRow | undefined
        if (!existing) {
            return null
        }
        const nextDisplayName = displayName.trim()
        if (nextDisplayName.length > 0) {
            database
                .prepare('UPDATE global_tags SET display_name = ?, updated_at = ? WHERE id = ?')
                .run(nextDisplayName, now, tagId)
            syncTagDisplayNameKeys(
                database,
                tagId,
                nextDisplayName,
                parseDisplayNames(existing.display_names),
            )
        }
        const albums = database
            .prepare('SELECT DISTINCT album_id FROM tags WHERE id = ?')
            .all(tagId) as { album_id: string }[]
        for (const row of albums) {
            syncAlbumTagCache(database, row.album_id, now)
        }
        const row = database
            .prepare(
                `SELECT g.*, COALESCE(c.assets, 0) AS asset_count
                 FROM global_tags g
                 LEFT JOIN tag_counts c ON c.tag_id = g.id
                 WHERE g.id = ?`,
            )
            .get(tagId) as unknown as RawTagRow
        return toTagRow(row)
    })
}

/**
 * 按关键字搜索全局标签，供标签输入补全使用。
 *
 * 关键字对 `name` 与 `display_name` 做大小写不敏感的子串匹配；
 * 空关键字返回全部全局标签。匹配与排序都下推到 SQL，只在内存里映射行，
 * 标签上万后补全输入框不会随每次按键复制整张表。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID，保留参数以兼容调用方
 * @param keyword 搜索关键字
 * @param limit 最多返回条数，默认 50
 * @returns 匹配的标签行，按全局资产数降序排列
 * @throws {Error} 底层数据库查询失败时抛出
 */
export function searchTags(
    database: AppDatabase,
    albumId: string,
    keyword: string,
    limit: number = 50,
): TagRow[] {
    void albumId
    const normalized = keyword.trim().toLowerCase()
    const columns = `SELECT g.*, COALESCE(c.assets, 0) AS asset_count
         FROM global_tags g
         LEFT JOIN tag_counts c ON c.tag_id = g.id`
    const where =
        normalized.length > 0
            ? ' WHERE instr(lower(g.name), ?) > 0 OR instr(lower(g.display_name), ?) > 0'
            : ''
    const rows = database
        .prepare(
            `${columns}${where}
             ORDER BY asset_count DESC, g.name_key ASC
             LIMIT ?`,
        )
        .all(
            ...(normalized.length > 0 ? [normalized, normalized] : []),
            limit,
        ) as unknown as RawTagRow[]
    return rows.map(toTagRow)
}
