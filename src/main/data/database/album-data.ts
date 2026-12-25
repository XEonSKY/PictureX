import type { AppDatabase } from './app-db'
import { thumbsPrepare } from './thumbs'

/** `sqlite_master` 中保存的 SQL 定义。 */
interface StoredDefinition {
    /** 对象名 */
    readonly name: string
    /** 原始建对象 SQL */
    readonly sql: string
}

/** 表格删除所需的数据库结构快照。 */
interface AlbumDeletionState {
    /** 是否存在文件名 FTS 表 */
    readonly hasFilenameFts: boolean
    /** 是否存在标签搜索 FTS 表 */
    readonly hasTagSearchFts: boolean
    /** 文件名 FTS 表原始建表 SQL */
    readonly filenameFtsSql: string | null
    /** 标签搜索 FTS 表原始建表 SQL */
    readonly tagSearchFtsSql: string | null
    /** 待临时停用的删除触发器 */
    readonly deleteTriggers: StoredDefinition[]
    /** 引用标签搜索 FTS 表的全部触发器，重建表时需一并停用 */
    readonly tagSearchTriggers: StoredDefinition[]
    /** `asset_tags` 的显式索引定义 */
    readonly assetTagIndexes: StoredDefinition[]
    /** `assets` 的显式索引定义 */
    readonly assetIndexes: StoredDefinition[]
    /** 目标相册的资产数 */
    readonly albumAssets: number
    /** 目标相册的标签关联数 */
    readonly albumTagLinks: number
    /** 全部相册的资产数 */
    readonly totalAssets: number
    /** 全部相册的标签关联数 */
    readonly totalTagLinks: number
}

/**
 * 转义 SQLite 标识符中的双引号。
 *
 * @param name 原始标识符
 * @returns 用双引号包裹的标识符
 */
function quoteIdentifier(name: string): string {
    return `"${name.replaceAll('"', '""')}"`
}

/**
 * 读取名称匹配对象的 SQL 定义。
 *
 * @param database 应用数据库
 * @param type `sqlite_master` 对象类型
 * @param condition 追加的 WHERE 子句，可包含 `?`
 * @param args WHERE 参数
 * @returns 匹配到的定义列表
 */
function readDefinitions(
    database: AppDatabase,
    type: 'trigger' | 'index',
    condition: string,
    ...args: (string | number)[]
): StoredDefinition[] {
    const rows = database
        .prepare(
            `SELECT name, sql FROM sqlite_master
             WHERE type = ? AND ${condition} AND sql IS NOT NULL`,
        )
        .all(type, ...args) as { name: string; sql: string }[]
    return rows.map((row) => ({ name: row.name, sql: row.sql }))
}

/**
 * 读取表或虚表的建表 SQL。
 *
 * @param database 应用数据库
 * @param name 表名
 * @returns 建表 SQL；不存在时为 null
 */
function readTableSql(database: AppDatabase, name: string): string | null {
    const row = database
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get(name) as { sql: string } | undefined
    return row?.sql ?? null
}

/**
 * 暂存删除相册时需要的数据库结构信息与规模计数。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @returns 删除状态快照
 */
function readDeletionState(database: AppDatabase, albumId: string): AlbumDeletionState {
    const filenameFtsSql = readTableSql(database, 'asset_filename_fts')
    const tagSearchFtsSql = readTableSql(database, 'asset_tag_search')
    const deleteTriggers = readDefinitions(
        database,
        'trigger',
        "name IN ('asset_tags_count_delete', 'assets_fts_ad', 'asset_tags_fts_ad')",
    )
    const tagSearchTriggers =
        tagSearchFtsSql === null
            ? []
            : readDefinitions(database, 'trigger', "sql LIKE '%asset_tag_search%'")
    const assetTagIndexes = readDefinitions(database, 'index', 'tbl_name = ?', 'asset_tags')
    const assetIndexes = readDefinitions(database, 'index', 'tbl_name = ?', 'assets')
    const count = (sql: string, ...args: (string | number)[]): number =>
        Number((database.prepare(sql).get(...args) as { n: number }).n)
    return {
        hasFilenameFts: filenameFtsSql !== null,
        hasTagSearchFts: tagSearchFtsSql !== null,
        filenameFtsSql,
        tagSearchFtsSql,
        deleteTriggers,
        tagSearchTriggers,
        assetTagIndexes,
        assetIndexes,
        albumAssets: count('SELECT COUNT(*) AS n FROM assets WHERE album_id = ?', albumId),
        albumTagLinks: count('SELECT COUNT(*) AS n FROM asset_tags WHERE album_id = ?', albumId),
        totalAssets: count('SELECT COUNT(*) AS n FROM assets'),
        totalTagLinks: count('SELECT COUNT(*) AS n FROM asset_tags'),
    }
}

/**
 * 临时停用指定触发器。
 *
 * @param database 应用数据库
 * @param triggers 触发器定义
 * @returns 无
 */
function dropTriggers(database: AppDatabase, triggers: readonly StoredDefinition[]): void {
    for (const trigger of triggers) {
        database.handle.exec(`DROP TRIGGER IF EXISTS ${quoteIdentifier(trigger.name)}`)
    }
}

/**
 * 按原定义重建显式索引。
 *
 * @param database 应用数据库
 * @param indexes 索引定义
 * @returns 无
 */
function recreateIndexes(database: AppDatabase, indexes: readonly StoredDefinition[]): void {
    for (const index of indexes) {
        database.handle.exec(index.sql)
    }
}

/**
 * 按原定义恢复触发器。
 *
 * @param database 应用数据库
 * @param triggers 触发器定义
 * @returns 无
 */
function restoreTriggers(database: AppDatabase, triggers: readonly StoredDefinition[]): void {
    for (const trigger of triggers) {
        database.handle.exec(trigger.sql)
    }
}

/**
 * 手动扣减待删相册中未删除资产对应的全局标签计数。
 *
 * 删除期间暂时停用 `asset_tags_count_delete` 触发器，避免逐行写计数；
 * 这里按标签聚合一次扣减，语义与触发器保持一致（回收站中的资产不重复扣减）。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @returns 无
 */
function subtractAlbumTagCounts(database: AppDatabase, albumId: string): void {
    database
        .prepare(
            `UPDATE tag_counts
             SET assets = MAX(0, assets - agg.n)
             FROM (
                 SELECT at.tag_id AS tag_id, COUNT(*) AS n
                 FROM asset_tags at
                 JOIN assets a ON a.album_id = at.album_id AND a.seq = at.asset_seq
                 WHERE at.album_id = ? AND a.deleted_at IS NULL
                 GROUP BY at.tag_id
             ) agg
             WHERE tag_counts.tag_id = agg.tag_id`,
        )
        .run(albumId)
}

/**
 * 删除相册的常规业务行。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @returns 无
 */
function deleteAlbumRows(database: AppDatabase, albumId: string): void {
    database.prepare('DELETE FROM asset_tags WHERE album_id = ?').run(albumId)
    database.prepare('DELETE FROM assets WHERE album_id = ?').run(albumId)
    thumbsPrepare(database, 'DELETE FROM thumb_index WHERE album_id = ?').run(albumId)
    database.prepare('DELETE FROM tags WHERE album_id = ?').run(albumId)
    database.prepare('DELETE FROM tag_album_counts WHERE album_id = ?').run(albumId)
    database
        .prepare(
            `DELETE FROM import_items
             WHERE task_id IN (SELECT id FROM import_tasks WHERE album_id = ?)`,
        )
        .run(albumId)
    database.prepare('DELETE FROM import_tasks WHERE album_id = ?').run(albumId)
    database.prepare('DELETE FROM tasks WHERE album_id = ?').run(albumId)
    database.prepare('DELETE FROM album_locks WHERE album_id = ?').run(albumId)
    database.prepare('DELETE FROM albums WHERE id = ?').run(albumId)
}

/**
 * 小批量删除路径：保留索引与 FTS 表，只批量清理本相册的 FTS 行。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param state 删除状态快照
 * @returns 无
 */
function deleteAlbumRowsIncremental(
    database: AppDatabase,
    albumId: string,
    state: AlbumDeletionState,
): void {
    if (state.hasFilenameFts) {
        // 外部内容 FTS 表必须通过特殊 delete 命令移除，不能直接 DELETE。
        database
            .prepare(
                `INSERT INTO asset_filename_fts(asset_filename_fts, rowid, filename)
                 SELECT 'delete', rowid, filename FROM assets WHERE album_id = ?`,
            )
            .run(albumId)
    }
    if (state.hasTagSearchFts) {
        database.prepare('DELETE FROM asset_tag_search WHERE album_id = ?').run(albumId)
    }
    deleteAlbumRows(database, albumId)
}

/**
 * 大批量删除路径：停用索引与 FTS 表，删完后按剩余数据重建。
 *
 * 删除多数数据时逐行维护索引和 FTS 非常慢；临时丢弃再重建只需扫描剩余行，
 * 在「移除一个大相册」场景从分钟级降到秒级。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param state 删除状态快照
 * @returns 无
 */
function deleteAlbumRowsBulk(
    database: AppDatabase,
    albumId: string,
    state: AlbumDeletionState,
): void {
    const triggersByName = new Map<string, StoredDefinition>()
    for (const trigger of [...state.deleteTriggers, ...state.tagSearchTriggers]) {
        triggersByName.set(trigger.name, trigger)
    }
    const triggers = [...triggersByName.values()]
    dropTriggers(database, triggers)
    subtractAlbumTagCounts(database, albumId)
    for (const index of state.assetTagIndexes) {
        database.handle.exec(`DROP INDEX IF EXISTS ${quoteIdentifier(index.name)}`)
    }
    for (const index of state.assetIndexes) {
        database.handle.exec(`DROP INDEX IF EXISTS ${quoteIdentifier(index.name)}`)
    }
    if (state.hasTagSearchFts) {
        database.handle.exec('DROP TABLE IF EXISTS asset_tag_search')
    }
    if (state.hasFilenameFts) {
        database.handle.exec('DROP TABLE IF EXISTS asset_filename_fts')
    }
    deleteAlbumRows(database, albumId)
    recreateIndexes(database, state.assetTagIndexes)
    recreateIndexes(database, state.assetIndexes)
    if (state.tagSearchFtsSql !== null) {
        database.handle.exec(state.tagSearchFtsSql)
        database.handle.exec(
            `INSERT INTO asset_tag_search(tag_id, album_id, asset_seq, name, display_name)
             SELECT t.tag_id, t.album_id, t.asset_seq, g.name, g.display_name
             FROM asset_tags t JOIN global_tags g ON g.id = t.tag_id`,
        )
    }
    if (state.filenameFtsSql !== null) {
        database.handle.exec(state.filenameFtsSql)
        database.handle.exec("INSERT INTO asset_filename_fts(asset_filename_fts) VALUES('rebuild')")
    }
    restoreTriggers(database, triggers)
}

/**
 * 删除相册在应用库中的全部数据行（含相册本身）。
 *
 * 删除顺序有语义要求：先删 `asset_tags`，此时资产行仍然存在且未删除，
 * 计数触发器才会正常扣减标签计数；若先删 `assets`，触发器条件失效，
 * 全局 `tag_counts` / `tag_album_counts` 会永久偏大。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @returns 无
 */
export function deleteAlbumData(database: AppDatabase, albumId: string): void {
    const state = readDeletionState(database, albumId)
    if (state.albumAssets === 0 && state.albumTagLinks === 0) {
        database.transaction(() => {
            deleteAlbumRows(database, albumId)
        })
        return
    }
    const remainingAssets = state.totalAssets - state.albumAssets
    const remainingTagLinks = state.totalTagLinks - state.albumTagLinks
    const bulk =
        (state.albumAssets >= 2000 && state.albumAssets > remainingAssets) ||
        (state.albumTagLinks >= 5000 && state.albumTagLinks > remainingTagLinks)
    database.transaction(() => {
        if (bulk) {
            deleteAlbumRowsBulk(database, albumId, state)
            return
        }
        dropTriggers(database, state.deleteTriggers)
        try {
            subtractAlbumTagCounts(database, albumId)
            deleteAlbumRowsIncremental(database, albumId, state)
        } finally {
            restoreTriggers(database, state.deleteTriggers)
        }
    })
}

/**
 * 异步删除相册数据：先让出一帧让渲染层更新「移除中」状态，再执行删除。
 *
 * 删除本身仍是同步事务以保证跨表一致；内部会针对大相册走批量重建路径，
 * 避免逐行触发搜索索引维护导致主进程长时间无响应。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @returns 删除完成时 resolve
 */
export async function deleteAlbumDataAsync(database: AppDatabase, albumId: string): Promise<void> {
    await new Promise<void>((resolve) => setImmediate(resolve))
    deleteAlbumData(database, albumId)
}
