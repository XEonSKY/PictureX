import { copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs'
import { extname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { AppError, type PixivImportResult } from '../../../renderer/contracts'
import type { AppDatabase } from '../../data/database'
import { PIXDB_FORMAT, PIXDB_VERSION, readPixivTableCounts } from './export'

const REQUIRED_TABLES = [
    'pixiv_illusts',
    'pixiv_illust_tags',
    'pixiv_illust_pages',
    'pixiv_authors',
    'pixiv_tags',
] as const

/** 导入选项。 */
export interface PixivImportOptions {
    /** 导入时间，用于备份文件名 */
    readonly now?: Date
}

function readPixdbMeta(source: DatabaseSync): void {
    const exists = source
        .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'meta'")
        .get()
    if (!exists) {
        throw new AppError('BAD_REQUEST', '不是有效的 .pixdb 文件')
    }
    const rows = source.prepare('SELECT key, value FROM meta').all() as unknown as {
        key: string
        value: string
    }[]
    const meta = Object.fromEntries(rows.map((row) => [row.key, row.value]))
    if (meta['format'] !== PIXDB_FORMAT) {
        throw new AppError('BAD_REQUEST', '不是有效的 .pixdb 文件')
    }
    if (meta['version'] !== String(PIXDB_VERSION)) {
        throw new AppError('BAD_REQUEST', '不支持的 .pixdb 版本，请重新导出')
    }
}

function assertPixdbTables(source: DatabaseSync): void {
    const rows = source
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all() as unknown as { name: string }[]
    const names = new Set(rows.map((row) => row.name))
    for (const table of REQUIRED_TABLES) {
        if (!names.has(table)) {
            throw new AppError('BAD_REQUEST', `导入文件缺少数据表：${table}`)
        }
    }
}

/**
 * 把目标格式 `.pixdb`（meta + 5 张全局资料表）合并进 `pixiv.db`。
 *
 * 作品、作者按主键覆盖；标签按业务键 `tag` 合并并重映射 `pixiv_tag_id`；导入前备份
 * `pixiv.db`，失败整体回滚。导入文件中的相册级记录（links/marks）不再携带。
 *
 * @param database 应用数据库
 * @param dataDir 引擎数据目录
 * @param sourcePath `.pixdb` 绝对路径
 * @param options 导入选项
 * @returns 导入结果与导入后的各表计数
 */
export function importPixivData(
    database: AppDatabase,
    dataDir: string,
    sourcePath: string,
    options: PixivImportOptions = {},
): PixivImportResult {
    const absolute = resolve(sourcePath)
    if (!existsSync(absolute)) {
        throw new AppError('NOT_FOUND', '导入文件不存在')
    }
    if (extname(absolute).toLowerCase() === '.pxp') {
        throw new AppError('BAD_REQUEST', '旧版 .pxp 已不再支持，请使用 .pixdb')
    }
    if (extname(absolute).toLowerCase() !== '.pixdb') {
        throw new AppError('BAD_REQUEST', '导入文件必须是 .pixdb')
    }
    if (absolute === resolve(database.path) || absolute === resolve(join(dataDir, 'pixiv.db'))) {
        throw new AppError('BAD_REQUEST', '不能导入当前正在使用的数据库')
    }
    const source = new DatabaseSync(absolute, { readOnly: true })
    let attached = false
    try {
        readPixdbMeta(source)
        assertPixdbTables(source)
        const backupDir = join(dataDir, 'backups')
        mkdirSync(backupDir, { recursive: true })
        const stamp = (options.now ?? new Date()).toISOString().replace(/[-:.]/g, '')
        const backupPath = join(backupDir, `pixiv-${stamp}.db`)
        if (existsSync(join(dataDir, 'pixiv.db'))) {
            copyFileSync(join(dataDir, 'pixiv.db'), backupPath)
        }
        database.handle.prepare('ATTACH DATABASE ? AS src').run(absolute)
        attached = true
        database.handle.exec('BEGIN IMMEDIATE')
        try {
            database.handle.exec(
                'INSERT OR REPLACE INTO main.pixiv_illusts SELECT * FROM src.pixiv_illusts',
            )
            database.handle.exec(
                'INSERT OR REPLACE INTO main.pixiv_authors SELECT * FROM src.pixiv_authors',
            )
            // SQLite 只在 SELECT 带 WHERE 时把 ON CONFLICT 解析成 upsert，
            // 否则会把 ON 当成 JOIN 约束并报 near "DO": syntax error。
            database.handle.exec(
                `INSERT INTO main.pixiv_tags (tag, translated_name, fetched_at, cover_url, cover_local_key, cover_fetched_at, cover_source)
                 SELECT tag, translated_name, fetched_at, cover_url, cover_local_key, cover_fetched_at, cover_source FROM src.pixiv_tags
                 WHERE true
                 ON CONFLICT(tag) DO UPDATE SET
                    translated_name = CASE WHEN excluded.translated_name <> '' THEN excluded.translated_name ELSE pixiv_tags.translated_name END,
                    fetched_at = CASE WHEN excluded.fetched_at > 0 THEN excluded.fetched_at ELSE pixiv_tags.fetched_at END,
                    cover_url = COALESCE(excluded.cover_url, pixiv_tags.cover_url),
                    cover_local_key = COALESCE(excluded.cover_local_key, pixiv_tags.cover_local_key),
                    cover_fetched_at = MAX(excluded.cover_fetched_at, pixiv_tags.cover_fetched_at),
                    cover_source = CASE WHEN excluded.cover_source <> '' THEN excluded.cover_source ELSE pixiv_tags.cover_source END`,
            )
            database.handle.exec(
                `DELETE FROM main.pixiv_illust_tags WHERE illust_id IN (SELECT illust_id FROM src.pixiv_illust_tags)`,
            )
            database.handle.exec(
                `INSERT INTO main.pixiv_illust_tags (illust_id, position, pixiv_tag_id)
                 SELECT it.illust_id, it.position, local_tag.pixiv_tag_id
                 FROM src.pixiv_illust_tags it
                 JOIN src.pixiv_tags src_tag ON src_tag.pixiv_tag_id = it.pixiv_tag_id
                 JOIN main.pixiv_tags local_tag ON local_tag.tag = src_tag.tag`,
            )
            database.handle.exec(
                `INSERT OR REPLACE INTO main.pixiv_illust_pages (illust_id, page_index, url)
                 SELECT illust_id, page_index, url FROM src.pixiv_illust_pages`,
            )
            database.handle.exec('COMMIT')
        } catch (error) {
            database.handle.exec('ROLLBACK')
            throw error
        }
        database.handle.exec('DETACH DATABASE src')
        attached = false
        return {
            path: absolute,
            backupPath,
            bytes: statSync(absolute).size,
            counts: readPixivTableCounts(database),
        }
    } finally {
        if (attached) {
            try {
                database.handle.exec('DETACH DATABASE src')
            } catch {
                // 事务失败后连接可能已经无法执行 DETACH，忽略。
            }
        }
        source.close()
    }
}
