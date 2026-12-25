import { randomBytes } from 'node:crypto'
import type { AppDatabase } from '../database'
import { fromUnixSeconds, toUnixSeconds } from '../util/time'
import { normalizeDisplayKey, normalizeDisplayKeys, parseDisplayNames } from './display-key'

/** 标签来源。 */
type TagOrigin = 'local' | 'pixiv'

/** 标签行。 */
export interface TagRow {
    id: string
    name: string
    nameKey: string
    displayName: string
    displayNames: Record<string, string>
    origin: TagOrigin
    color: string | null
    assetCount: number
    createdAt: number
    updatedAt: number
}

/** 创建标签参数。 */
export interface CreateTagInput {
    /** 创建后需要刷新缓存的相册；省略时只写入全局表 */
    albumId?: string
    name: string
    displayName?: string
    displayNames?: Record<string, string>
    origin?: TagOrigin
    color?: string | null
    now?: number
}

/** 数据库原始行。 */
export interface RawTagRow {
    id: string
    name: string
    name_key: string
    display_name: string
    display_names: string
    origin: string
    color: string | null
    asset_count: number
    created_at: number
    updated_at: number
}

/**
 * 归一化标签名，作为唯一键。
 *
 * @param name 原始名称
 * @returns 归一化名称
 */
export function normalizeTagKey(name: string): string {
    return name.normalize('NFKC').trim().toLowerCase()
}

/**
 * 映射数据库行。
 *
 * @param row 原始行
 * @returns 标签行
 */
export function toTagRow(row: RawTagRow): TagRow {
    return {
        id: row.id,
        name: row.name,
        nameKey: row.name_key,
        displayName: row.display_name,
        displayNames: parseDisplayNames(row.display_names),
        origin: row.origin === 'pixiv' ? 'pixiv' : 'local',
        color: row.color,
        assetCount: row.asset_count,
        createdAt: fromUnixSeconds(row.created_at),
        updatedAt: fromUnixSeconds(row.updated_at),
    }
}

/**
 * 按显示名查找全局标签，用于统一多语言同名标签。
 *
 * @param database 应用数据库
 * @param displayName 显示名
 * @returns 命中的标签行，未命中返回 null
 */
function findByDisplayName(database: AppDatabase, displayName: string): RawTagRow | null {
    const normalized = normalizeDisplayKey(displayName)
    if (normalized.length === 0) {
        return null
    }
    // 走显示名索引表：命中即返回，不再把 global_tags 全表取回逐行做归一化比较。
    // 计数走 tag_counts 聚合表，不再对每个标签做一次 asset_tags 子查询。
    const row = database
        .prepare(
            `SELECT g.*, COALESCE(c.assets, 0) AS asset_count
             FROM global_tag_names AS n
             JOIN global_tags AS g ON g.id = n.tag_id
             LEFT JOIN tag_counts AS c ON c.tag_id = g.id
             WHERE n.display_key = ?
             ORDER BY g.created_at ASC
             LIMIT 1`,
        )
        .get(normalized) as unknown as RawTagRow | undefined
    return row ?? null
}

/**
 * 同步标签的显示名索引行。
 *
 * 显示名或语言显示名变化后必须重建索引行，否则查找仍会命中旧名字。
 *
 * @param database 应用数据库
 * @param tagId 标签 ID
 * @param displayName 主显示名
 * @param displayNames 各语言显示名
 * @returns 无
 */
export function syncTagDisplayNameKeys(
    database: AppDatabase,
    tagId: string,
    displayName: string,
    displayNames: Record<string, string>,
): void {
    database.prepare('DELETE FROM global_tag_names WHERE tag_id = ?').run(tagId)
    const insert = database.prepare(
        'INSERT OR IGNORE INTO global_tag_names (tag_id, display_key) VALUES (?, ?)',
    )
    for (const key of normalizeDisplayKeys(displayName, displayNames)) {
        insert.run(tagId, key)
    }
}

/**
 * 补齐缺失显示名索引行的标签。
 *
 * 用于批量并入历史标签后一次性对齐索引，避免逐个标签重建。
 *
 * @param database 应用数据库
 * @returns 无
 */
function syncMissingTagDisplayNameKeys(database: AppDatabase): void {
    const rows = database
        .prepare(
            `SELECT g.id AS id, g.display_name AS display_name, g.display_names AS display_names
             FROM global_tags AS g
             WHERE NOT EXISTS (SELECT 1 FROM global_tag_names AS n WHERE n.tag_id = g.id)`,
        )
        .all() as { id: string; display_name: string; display_names: string }[]
    for (const row of rows) {
        syncTagDisplayNameKeys(
            database,
            row.id,
            row.display_name,
            parseDisplayNames(row.display_names),
        )
    }
}

/**
 * 读取标签的全局资产计数。
 *
 * @param database 应用数据库
 * @param tagId 标签 ID
 * @returns 使用该标签的资产数量
 */
function globalCount(database: AppDatabase, tagId: string): number {
    const row = database.prepare('SELECT assets FROM tag_counts WHERE tag_id = ?').get(tagId) as
        { assets: number } | undefined
    return row?.assets ?? 0
}

/**
 * 读取标签在指定相册内的资产计数。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param tagId 标签 ID
 * @returns 相册内使用该标签的资产数量
 */
function albumCount(database: AppDatabase, albumId: string, tagId: string): number {
    const row = database
        .prepare('SELECT COUNT(*) AS total FROM asset_tags WHERE album_id = ? AND tag_id = ?')
        .get(albumId, tagId) as { total: number }
    return row.total
}

/**
 * 用全局表刷新相册标签缓存。
 *
 * 相册的 `tags` 表只保存本相册用到的标签定义，属于可丢弃的缓存；
 * 已存在但暂无资产使用的标签会保留下来，避免同步冲突判断丢失定义。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param now 当前时间
 * @returns 无
 */
export function syncAlbumTagCache(
    database: AppDatabase,
    albumId: string,
    now: number = Date.now(),
): void {
    // 全局已删除的标签不再保留缓存。
    database
        .prepare('DELETE FROM tags WHERE album_id = ? AND id NOT IN (SELECT id FROM global_tags)')
        .run(albumId)
    // 补入本相册资产用到、但缓存里还没有的标签。
    database
        .prepare(
            `INSERT OR IGNORE INTO tags (album_id, id, name, name_key, display_name, display_names,
                origin, color, asset_count, created_at, updated_at)
             SELECT ?, g.id, g.name, g.name_key, g.display_name, g.display_names,
                g.origin, g.color, 0, g.created_at, ?
             FROM global_tags AS g
             WHERE EXISTS (SELECT 1 FROM asset_tags a
                 WHERE a.album_id = ? AND a.tag_id = g.id)`,
        )
        .run(albumId, toUnixSeconds(now), albumId)
    // 全局改名或合并后同步缓存字段。
    database
        .prepare(
            `UPDATE tags SET name = g.name, name_key = g.name_key,
                display_name = g.display_name, display_names = g.display_names,
                origin = g.origin, color = g.color, updated_at = ?
             FROM global_tags AS g
             WHERE tags.album_id = ? AND tags.id = g.id`,
        )
        .run(toUnixSeconds(now), albumId)
    // 刷新相册内计数：先清空再按一次 GROUP BY 回填，避免逐标签相关子查询。
    database.prepare('UPDATE tags SET asset_count = 0 WHERE album_id = ?').run(albumId)
    database
        .prepare(
            `UPDATE tags SET asset_count = c.assets
             FROM (
                 SELECT tag_id, COUNT(*) AS assets
                 FROM asset_tags WHERE album_id = ? GROUP BY tag_id
             ) AS c
             WHERE tags.album_id = ? AND tags.id = c.tag_id`,
        )
        .run(albumId, albumId)
}

/**
 * 重建所有使用该标签的相册缓存。
 *
 * @param database 应用数据库
 * @param tagId 标签 ID
 * @param now 当前时间
 * @returns 无
 */
function syncAlbumsUsing(database: AppDatabase, tagId: string, now: number): void {
    const rows = database
        .prepare('SELECT DISTINCT album_id FROM asset_tags WHERE tag_id = ?')
        .all(tagId) as { album_id: string }[]
    const cacheRows = database
        .prepare('SELECT DISTINCT album_id FROM tags WHERE id = ?')
        .all(tagId) as { album_id: string }[]
    const albums = new Set([
        ...rows.map((row) => row.album_id),
        ...cacheRows.map((row) => row.album_id),
    ])
    for (const albumId of albums) {
        syncAlbumTagCache(database, albumId, now)
    }
}

/**
 * 把历史遗留的相册标签统一到全局表，并重建缓存。
 *
 * 同名标签只保留最早创建的全局 ID；相册内引用旧 ID 的资产关联会被改写到新 ID。
 * 函数幂等，可在每次启动时执行。
 *
 * @param database 应用数据库
 * @param now 当前时间
 * @returns 无
 */
export function normalizeTagStore(database: AppDatabase, now: number = Date.now()): void {
    database.transaction(() => {
        // 同步或旧版本可能在相册表里留下全局表没有的标签，先并入全局表。
        // 没有新行时这条语句本身就是空操作，不会产生写入。
        database
            .prepare(
                `INSERT OR IGNORE INTO global_tags
                    (id, name, name_key, display_name, display_names, origin, color,
                     created_at, updated_at)
                 SELECT id, name, name_key, display_name, display_names, origin, color,
                    created_at, updated_at
                 FROM tags ORDER BY created_at ASC`,
            )
            .run()
        const globals = database.prepare('SELECT id, name_key FROM global_tags').all() as {
            id: string
            name_key: string
        }[]
        const idByKey = new Map(globals.map((row) => [row.name_key, row.id]))

        // 批量并入的历史标签要补齐显示名索引，否则按显示名查找会漏掉它们。
        syncMissingTagDisplayNameKeys(database)

        // 只有「与全局键不一致」的缓存行才需要改写关联；键一致的缓存行本来就是目标状态。
        const cacheRows = database
            .prepare(
                `SELECT t.album_id AS album_id, t.id AS id, t.name_key AS name_key
                 FROM tags AS t
                 WHERE NOT EXISTS (
                     SELECT 1 FROM global_tags AS g
                     WHERE g.id = t.id AND g.name_key = t.name_key
                 )`,
            )
            .all() as {
            album_id: string
            id: string
            name_key: string
        }[]
        for (const row of cacheRows) {
            const target = idByKey.get(row.name_key)
            if (!target || target === row.id) {
                continue
            }
            database
                .prepare(
                    `UPDATE OR IGNORE asset_tags SET tag_id = ?
                     WHERE album_id = ? AND tag_id = ?`,
                )
                .run(target, row.album_id, row.id)
            database
                .prepare('DELETE FROM asset_tags WHERE album_id = ? AND tag_id = ?')
                .run(row.album_id, row.id)
        }

        // 缓存全量重写代价与相册数成正比，启动时不该为没变化的相册付这笔钱：
        // 先用一条 UNION 查询找出「定义缺失/多余/字段或计数不一致」的相册，只刷新它们。
        const stale = database
            .prepare(
                `SELECT DISTINCT album_id FROM tags AS t
                  WHERE NOT EXISTS (SELECT 1 FROM global_tags AS g WHERE g.id = t.id)
                 UNION
                 SELECT DISTINCT a.album_id FROM asset_tags AS a
                  WHERE NOT EXISTS (
                      SELECT 1 FROM tags AS t WHERE t.album_id = a.album_id AND t.id = a.tag_id
                  )
                 UNION
                 SELECT DISTINCT t.album_id FROM tags AS t
                  JOIN global_tags AS g ON g.id = t.id
                  WHERE t.name <> g.name OR t.name_key <> g.name_key
                     OR t.display_name <> g.display_name OR t.display_names <> g.display_names
                     OR t.origin <> g.origin OR t.color IS NOT g.color
                 UNION
                 SELECT DISTINCT t.album_id FROM tags AS t
                  WHERE t.asset_count <> (
                      SELECT COUNT(*) FROM asset_tags AS a
                      WHERE a.album_id = t.album_id AND a.tag_id = t.id
                  )`,
            )
            .all() as { album_id: string }[]
        for (const row of stale) {
            syncAlbumTagCache(database, row.album_id, now)
        }
    })
}

/**
 * 创建或复用全局标签。
 *
 * 同名只保留一个标签；显示名更新不影响标签 ID。
 *
 * @param database 应用数据库
 * @param input 创建参数
 * @returns 标签行
 * @throws {RangeError} 名称为空时抛出
 */
export function createOrGetTag(database: AppDatabase, input: CreateTagInput): TagRow {
    const name = input.name.trim()
    if (name.length === 0) {
        throw new RangeError('标签名不能为空')
    }
    const nameKey = normalizeTagKey(name)
    const now = input.now ?? Date.now()

    return database.transaction(() => {
        const displayName = input.displayName?.trim()
        let existing = database
            .prepare(
                'SELECT id, name, name_key, display_name, display_names, origin, color, created_at, updated_at FROM global_tags WHERE name_key = ?',
            )
            .get(nameKey) as Omit<RawTagRow, 'asset_count'> | undefined
        if (!existing && displayName) {
            const matched = findByDisplayName(database, displayName)
            if (matched) {
                existing = matched
            }
        }

        let tagId: string
        if (existing) {
            tagId = existing.id
            const mergedNames = {
                ...parseDisplayNames(existing.display_names),
                ...(input.displayNames ?? {}),
            }
            const nextDisplayName = displayName || existing.display_name
            const changed =
                nextDisplayName !== existing.display_name ||
                JSON.stringify(mergedNames) !== existing.display_names
            if (changed) {
                database
                    .prepare(
                        `UPDATE global_tags SET display_name = ?, display_names = ?, updated_at = ?
                         WHERE id = ?`,
                    )
                    .run(nextDisplayName, JSON.stringify(mergedNames), toUnixSeconds(now), tagId)
                syncTagDisplayNameKeys(database, tagId, nextDisplayName, mergedNames)
            }
        } else {
            tagId = randomBytes(6).toString('hex')
            const finalDisplayName = displayName || name
            const displayNames = input.displayNames ?? {}
            database
                .prepare(
                    `INSERT INTO global_tags (id, name, name_key, display_name, display_names,
                        origin, color, created_at, updated_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                )
                .run(
                    tagId,
                    name,
                    nameKey,
                    finalDisplayName,
                    JSON.stringify(displayNames),
                    input.origin ?? 'local',
                    input.color ?? null,
                    toUnixSeconds(now),
                    toUnixSeconds(now),
                )
            syncTagDisplayNameKeys(database, tagId, finalDisplayName, displayNames)
        }

        // 相册侧不再维护一份「标签定义副本」：全局表就是唯一真源，
        // 相册内可见性由 tag_album_counts 的计量行决定（显式创建时补一条 0 计量行）。
        if (input.albumId) {
            // 相册侧保留一份定义副本：跨设备同步与冲突检测读的是这张表。
            // 计数只在副本里记录，权威计数由 tag_album_counts 维护。
            database
                .prepare(
                    `INSERT OR IGNORE INTO tags (album_id, id, name, name_key, display_name,
                        display_names, origin, color, asset_count, created_at, updated_at)
                     SELECT ?, g.id, g.name, g.name_key, g.display_name, g.display_names,
                        g.origin, g.color, 0, g.created_at, ?
                     FROM global_tags AS g WHERE g.id = ?`,
                )
                .run(input.albumId, toUnixSeconds(now), tagId)
            database
                .prepare(
                    `INSERT OR IGNORE INTO tag_album_counts (tag_id, album_id, assets)
                     VALUES (?, ?, 0)`,
                )
                .run(tagId, input.albumId)
        }

        const row = database
            .prepare('SELECT * FROM global_tags WHERE id = ?')
            .get(tagId) as unknown as RawTagRow
        return toTagRow({
            ...row,
            asset_count: input.albumId
                ? albumCount(database, input.albumId, tagId)
                : globalCount(database, tagId),
        })
    })
}

/**
 * 设置标签在指定语言下的显示名。
 *
 * @param database 应用数据库
 * @param tagId 标签 ID
 * @param language 语言代码
 * @param name 显示名
 * @param now 当前时间
 * @returns 更新后的标签行；标签不存在返回 null
 */
export function setTagDisplayName(
    database: AppDatabase,
    tagId: string,
    language: string,
    name: string,
    now: number = Date.now(),
): TagRow | null {
    return database.transaction(() => {
        const existing = database.prepare('SELECT * FROM global_tags WHERE id = ?').get(tagId) as
            RawTagRow | undefined
        if (!existing) {
            return null
        }
        const displayNames = parseDisplayNames(existing.display_names)
        displayNames[language] = name.trim()
        database
            .prepare('UPDATE global_tags SET display_names = ?, updated_at = ? WHERE id = ?')
            .run(JSON.stringify(displayNames), toUnixSeconds(now), tagId)
        syncTagDisplayNameKeys(database, tagId, existing.display_name, displayNames)
        syncAlbumsUsing(database, tagId, now)
        return toTagRow({
            ...existing,
            display_names: JSON.stringify(displayNames),
            updated_at: toUnixSeconds(now),
            asset_count: globalCount(database, tagId),
        })
    })
}

/**
 * 列出相册缓存中的标签，仅包含本相册图片用到的标签。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @returns 标签行
 */
export function listTags(database: AppDatabase, albumId: string): TagRow[] {
    const rows = database
        .prepare(
            `SELECT g.*, COALESCE(c.assets, 0) AS asset_count
             FROM tag_album_counts AS c
             JOIN global_tags AS g ON g.id = c.tag_id
             WHERE c.album_id = ?
             ORDER BY c.assets DESC, g.name_key ASC`,
        )
        .all(albumId) as unknown as RawTagRow[]
    return rows.map(toTagRow)
}

/**
 * 按 ID 读取单个全局标签（含资产计数）。
 *
 * @param database 应用数据库
 * @param id 标签 ID
 * @returns 标签行；不存在时返回 null
 */
export function getGlobalTag(database: AppDatabase, id: string): TagRow | null {
    const row = database
        .prepare(
            `SELECT g.*, COALESCE(c.assets, 0) AS asset_count
             FROM global_tags AS g
             LEFT JOIN tag_counts AS c ON c.tag_id = g.id
             WHERE g.id = ?`,
        )
        .get(id) as unknown as RawTagRow | undefined
    return row ? toTagRow(row) : null
}

/**
 * 列出全局标签及全局资产计数。
 *
 * @param database 应用数据库
 * @returns 标签行
 */
export function listGlobalTags(database: AppDatabase): TagRow[] {
    // 计数表由触发器维护，这里只读一份索引表；不再每次查询做全表分组。
    const rows = database
        .prepare(
            `SELECT g.*, COALESCE(c.assets, 0) AS asset_count
             FROM global_tags AS g
             LEFT JOIN tag_counts AS c ON c.tag_id = g.id
             ORDER BY asset_count DESC, g.name_key ASC`,
        )
        .all() as unknown as RawTagRow[]
    return rows.map(toTagRow)
}

/**
 * 把标签关联到资产并刷新计数。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param assetSeq 资产序号
 * @param tagId 标签 ID
 * @param now 当前时间
 * @returns 关联后标签在本相册内的资产计数
 */
export function attachTag(
    database: AppDatabase,
    albumId: string,
    assetSeq: number,
    tagId: string,
    now: number = Date.now(),
): number {
    const count = database.transaction(() => {
        const inserted = database
            .prepare(
                `INSERT OR IGNORE INTO asset_tags (album_id, asset_seq, tag_id, created_at)
                 VALUES (?, ?, ?, ?)`,
            )
            .run(albumId, assetSeq, tagId, toUnixSeconds(now))
        // 全局/相册计数由 asset_tags 上的触发器维护；相册定义副本的 asset_count 供同步
        // 与冲突检测读取，这里按增量同步一次，不再整册重算。
        if (Number(inserted.changes) > 0) {
            // 相册定义副本按需补行：跨相册复制时目标相册可能还没有这条标签。
            database
                .prepare(
                    `INSERT OR IGNORE INTO tags (album_id, id, name, name_key, display_name,
                        display_names, origin, color, asset_count, created_at, updated_at)
                     SELECT ?, g.id, g.name, g.name_key, g.display_name, g.display_names,
                        g.origin, g.color, 0, g.created_at, ?
                     FROM global_tags AS g WHERE g.id = ?`,
                )
                .run(albumId, toUnixSeconds(now), tagId)
            database
                .prepare(
                    'UPDATE tags SET asset_count = asset_count + 1 WHERE album_id = ? AND id = ?',
                )
                .run(albumId, tagId)
        }
        return albumCount(database, albumId, tagId)
    })
    return count
}

/**
 * 解除标签与资产的关联并刷新计数。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param assetSeq 资产序号
 * @param tagId 标签 ID
 * @returns 解除后标签在本相册内的资产计数
 */
export function detachTag(
    database: AppDatabase,
    albumId: string,
    assetSeq: number,
    tagId: string,
): number {
    const count = database.transaction(() => {
        const removed = database
            .prepare('DELETE FROM asset_tags WHERE album_id = ? AND asset_seq = ? AND tag_id = ?')
            .run(albumId, assetSeq, tagId)
        if (Number(removed.changes) > 0) {
            database
                .prepare(
                    'UPDATE tags SET asset_count = MAX(0, asset_count - 1) WHERE album_id = ? AND id = ?',
                )
                .run(albumId, tagId)
        }
        return albumCount(database, albumId, tagId)
    })
    return count
}

/**
 * 合并标签：把源标签的资产关联迁移到目标标签并删除源标签。
 *
 * 合并作用于全局：所有相册中引用源标签的关联都会迁移。
 *
 * @param database 应用数据库
 * @param sourceId 源标签 ID
 * @param targetId 目标标签 ID
 * @param now 当前时间
 * @returns 合并后目标标签的全局资产计数
 * @throws {RangeError} 源与目标相同时抛出
 */
export function mergeTags(
    database: AppDatabase,
    sourceId: string,
    targetId: string,
    now: number = Date.now(),
): number {
    if (sourceId === targetId) {
        throw new RangeError('不能合并到自身')
    }
    return database.transaction(() => {
        const target = database.prepare('SELECT id FROM global_tags WHERE id = ?').get(targetId) as
            { id: string } | undefined
        if (!target) {
            throw new RangeError('目标标签不存在')
        }
        const albums = database
            .prepare('SELECT DISTINCT album_id FROM asset_tags WHERE tag_id = ?')
            .all(sourceId) as { album_id: string }[]
        database
            .prepare('UPDATE OR IGNORE asset_tags SET tag_id = ? WHERE tag_id = ?')
            .run(targetId, sourceId)
        database.prepare('DELETE FROM asset_tags WHERE tag_id = ?').run(sourceId)
        database.prepare('DELETE FROM tags WHERE id = ?').run(sourceId)
        database.prepare('DELETE FROM global_tags WHERE id = ?').run(sourceId)
        // 源标签合并后其计数行不再有人维护，显式清理避免留下孤儿计数（ENG-12）。
        database.prepare('DELETE FROM tag_counts WHERE tag_id = ?').run(sourceId)
        database.prepare('DELETE FROM tag_album_counts WHERE tag_id = ?').run(sourceId)
        const cacheAlbums = database
            .prepare('SELECT DISTINCT album_id FROM tags WHERE id = ?')
            .all(targetId) as { album_id: string }[]
        for (const row of [...albums, ...cacheAlbums]) {
            syncAlbumTagCache(database, row.album_id, now)
        }
        return globalCount(database, targetId)
    })
}
