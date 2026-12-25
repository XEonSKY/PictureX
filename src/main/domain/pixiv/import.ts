import { existsSync, statSync } from 'node:fs'
import { extname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { AppError, type PixivImportResult } from '../../../renderer/contracts'
import type { AppDatabase } from '../../data/database'
import { backupPixivDatabase, PIXDB_FORMAT, PIXDB_VERSION, readPixivTableCounts } from './export'
import { pixivDataDir } from './paths'
import { convertPixivTimesToSeconds } from './schema'

/** 导入时必须存在的表。 */
const REQUIRED_TABLES = [
    'pixiv_illusts',
    'pixiv_authors',
    'pixiv_tags',
    'pixiv_links',
    'pixiv_marks',
    'pixiv_custom_tags',
] as const

/** 导入选项。 */
export interface PixivImportOptions {
    /** 导入时间，用于备份文件名 */
    readonly now?: Date
}

/**
 * 读取 .pixdb 的 meta 表。
 *
 * @param source 已打开的导出库
 * @returns 键值映射
 * @throws {AppError} 不是 .pixdb 或版本不受支持时抛出
 */
function readPixdbMeta(source: DatabaseSync): Record<string, string> {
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
    const meta: Record<string, string> = {}
    for (const row of rows) {
        meta[row.key] = row.value
    }
    if (meta.format !== PIXDB_FORMAT) {
        throw new AppError('BAD_REQUEST', '不是有效的 .pixdb 文件')
    }
    if (meta.version !== String(PIXDB_VERSION)) {
        throw new AppError('BAD_REQUEST', '不支持的 .pixdb 版本，请重新导出')
    }
    return meta
}

/**
 * 校验导出库包含全部必需表。
 *
 * @param source 已打开的导出库
 * @returns 无
 * @throws {AppError} 缺少表时抛出
 */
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
 * 把 .pixdb 合并进当前库。
 *
 * 作品/作者/标签/标记按主键覆盖，本地映射保留已有行（`INSERT OR IGNORE`），
 * 避免导入把本机已有页映射冲掉；导入前自动备份 app.db，失败整体回滚。
 *
 * @param database 应用数据库
 * @param dataDir 引擎数据目录
 * @param sourcePath 用户选择的 .pixdb 绝对路径
 * @param options 导入选项
 * @returns 导入结果与导入后的各表计数
 * @throws {AppError} 文件不存在、扩展名/格式/版本不受支持或合并失败时抛出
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
    if (absolute === resolve(database.path)) {
        throw new AppError('BAD_REQUEST', '不能导入当前正在使用的数据库')
    }
    const source = new DatabaseSync(absolute)
    // ATTACH 必须在事务外执行；整个合并过程放在一个立即事务里，失败可整体回滚。
    let attached = false
    try {
        readPixdbMeta(source)
        assertPixdbTables(source)
        const backupPath = backupPixivDatabase(
            database,
            join(pixivDataDir(dataDir), 'backup'),
            options.now ?? new Date(),
        )
        database.handle.prepare('ATTACH DATABASE ? AS src').run(absolute)
        attached = true
        database.handle.exec('BEGIN IMMEDIATE')
        try {
            for (const table of REQUIRED_TABLES) {
                const conflict = table === 'pixiv_links' ? 'OR IGNORE' : 'OR REPLACE'
                database.handle.exec(
                    `INSERT ${conflict} INTO main."${table}" SELECT * FROM src."${table}"`,
                )
            }
            // 历史导出可能只带链接不带上标记：导入后按链接补一次。
            database.handle.exec(
                `UPDATE main.pixiv_illusts SET has_local_ever = 1
                 WHERE id IN (SELECT DISTINCT illust_id FROM main.pixiv_links)`,
            )
            // 旧版 .pixdb 内的毫秒时间在导入时统一换算为 Unix 秒。
            convertPixivTimesToSeconds(database)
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
