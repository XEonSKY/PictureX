import { copyFileSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { AppError, type PixivExportResult } from '../../../renderer/contracts'
import type { AppDatabase } from '../../data/database'
import { authorKeySql } from './author-key'
import { pixivExportDir } from './paths'

/**
 * 导出文件格式。
 *
 * .pixdb 就是一份标准 SQLite 数据库：表与模块表同构，meta 表记录格式与版本。
 * 不压缩、不套 zip，导入端可以直接按表校验并流式合并。
 */
export const PIXDB_FORMAT = 'picturex-pixiv-db'

/** 当前导出格式版本；旧 .pxp 与更早的 .pixdb 一律拒绝。 */
export const PIXDB_VERSION = 2

/** 导出/导入覆盖的模块自有表。 */
const PIXDB_TABLES = [
    'pixiv_illusts',
    'pixiv_authors',
    'pixiv_tags',
    'pixiv_links',
    'pixiv_marks',
    'pixiv_custom_tags',
] as const

/** 导出选项。 */
export interface PixivExportOptions {
    /** 用户在保存对话框里选择的绝对路径；省略时写到数据目录 exports 下 */
    readonly targetPath?: string
    /** 导出时间，默认当前时间 */
    readonly now?: Date
    /** 中止信号：路由取消或进程退出时停止复制并清理临时文件 */
    readonly signal?: AbortSignal
    /** 进度回调：已复制行数与总行数 */
    readonly onProgress?: (done: number, total: number) => void
}

/** 每复制多少行让出一次事件循环，避免大库导出把 IPC 全卡住。 */
const yieldEveryRows = 500

/** 让出一帧事件循环，给其它请求留出处理机会。 */
async function yieldToLoop(): Promise<void> {
    await new Promise<void>((resolve) => {
        setImmediate(resolve)
    })
}

/**
 * 抛出中止错误。
 *
 * @throws {AppError} 总是抛出
 */
function throwAborted(): never {
    throw new AppError('UNAVAILABLE', '导出已取消')
}

/**
 * 检查中止信号。
 *
 * @param signal 中止信号
 * @returns 无
 * @throws {AppError} 已中止时抛出
 */
function assertNotAborted(signal: AbortSignal | undefined): void {
    if (signal?.aborted === true) {
        throwAborted()
    }
}

/**
 * 生成导出文件名里的时间戳。
 *
 * 用 ISO 时间去掉分隔符里的冒号与点，保证在 Windows 上也是合法文件名。
 *
 * @param date 导出时间
 * @returns 形如 20261128T184553123 的时间戳
 */
function timestampOf(date: Date): string {
    return date.toISOString().replace(/[-:]/g, '').replace('.', '').replace('Z', '')
}

/**
 * 读取一张表的行数。
 *
 * @param handle 数据库连接
 * @param table 表名（只来自固定清单）
 * @returns 行数
 */
function countRows(handle: DatabaseSync, table: string): number {
    const row = handle.prepare(`SELECT COUNT(*) AS total FROM "${table}"`).get() as
        { total: number } | undefined
    return row?.total ?? 0
}

/**
 * 读取一张表的列名。
 *
 * @param handle 数据库连接
 * @param table 表名（只来自固定清单）
 * @returns 列名数组，顺序与建表一致
 */
function readColumns(handle: DatabaseSync, table: string): string[] {
    const rows = handle.prepare(`PRAGMA table_info("${table}")`).all() as unknown as {
        name: string
    }[]
    return rows.map((row) => row.name)
}

/**
 * 把模块自有表逐表复制到一个新的 .pixdb。
 *
 * 直接从源连接流式读取（不 ATTACH，兼容内存库与文件库），先复制数据再统一建索引；
 * 构建失败或进程中断时删除临时文件，成功后再原子换名。
 *
 * @param source 应用数据库连接
 * @param targetPath 目标绝对路径
 * @param now 导出时间
 * @returns 各表行数
 * @throws {AppError} 缺少数据表时抛出
 */
async function writePixdb(
    source: DatabaseSync,
    targetPath: string,
    now: Date,
    options: {
        readonly signal?: AbortSignal
        readonly onProgress?: (done: number, total: number) => void
    },
): Promise<Record<string, number>> {
    const tempPath = `${targetPath}.tmp`
    rmSync(tempPath, { force: true })
    const target = new DatabaseSync(tempPath)
    const placeholders = PIXDB_TABLES.map(() => '?').join(', ')
    try {
        target.exec('PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF;')
        const tables = source
            .prepare(
                `SELECT name, sql FROM sqlite_master
                 WHERE type = 'table' AND name IN (${placeholders})`,
            )
            .all(...PIXDB_TABLES) as unknown as { name: string; sql: string }[]
        const tableNames = new Set(tables.map((row) => row.name))
        for (const table of PIXDB_TABLES) {
            if (!tableNames.has(table)) {
                throw new AppError('INTERNAL', `导出缺少数据表：${table}`)
            }
        }
        // 进度按总行数上报：先统计一次，避免中途才发现总量。
        const totalRows = PIXDB_TABLES.reduce((sum, table) => sum + countRows(source, table), 0)
        let totalWritten = 0
        target.exec('BEGIN')
        for (const row of tables) {
            target.exec(row.sql)
        }
        const counts: Record<string, number> = {}
        for (const table of PIXDB_TABLES) {
            assertNotAborted(options.signal)
            const columns = readColumns(source, table)
            const quoted = columns.map((column) => `"${column}"`).join(', ')
            const values = columns.map(() => '?').join(', ')
            const insert = target.prepare(`INSERT INTO "${table}" (${quoted}) VALUES (${values})`)
            let written = 0
            for (const row of source.prepare(`SELECT * FROM "${table}"`).iterate()) {
                insert.run(
                    ...columns.map((column) => (row as Record<string, unknown>)[column] as never),
                )
                written += 1
                if (written % yieldEveryRows === 0) {
                    options.onProgress?.(totalWritten + written, totalRows)
                    assertNotAborted(options.signal)
                    // 分批让出事件循环：大库导出期间缩略图与任务进度等 IPC 仍可响应。
                    await yieldToLoop()
                }
            }
            totalWritten += written
            counts[table] = written
        }
        const indexRows = source
            .prepare(
                `SELECT sql FROM sqlite_master
                 WHERE type = 'index' AND sql IS NOT NULL AND tbl_name IN (${placeholders})`,
            )
            .all(...PIXDB_TABLES) as unknown as { sql: string }[]
        for (const row of indexRows) {
            target.exec(row.sql)
        }
        target.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
        const meta = target.prepare('INSERT INTO meta (key, value) VALUES (?, ?)')
        meta.run('format', PIXDB_FORMAT)
        meta.run('version', String(PIXDB_VERSION))
        meta.run('schemaVersion', String(PIXDB_VERSION))
        meta.run('exportedAt', String(Math.floor(now.getTime() / 1000)))
        meta.run('counts', JSON.stringify(counts))
        options.onProgress?.(totalWritten, totalRows)
        target.exec('COMMIT')
        target.close()
        renameSync(tempPath, targetPath)
        return counts
    } catch (error) {
        try {
            target.close()
        } catch {
            // 连接已关闭或事务失败：忽略二次关闭错误。
        }
        rmSync(tempPath, { force: true })
        rmSync(`${tempPath}-journal`, { force: true })
        rmSync(`${tempPath}-wal`, { force: true })
        rmSync(`${tempPath}-shm`, { force: true })
        throw error
    }
}

/**
 * 把本地全部 Pixiv 数据导出为未压缩的 .pixdb。
 *
 * 导出覆盖模块全部自有表（作品、作者、标签、本地映射、同步标记、自定义标签），
 * 不含图片本体；渲染层传入保存路径时写到该位置，否则落到数据目录 exports。
 *
 * @param database 应用数据库
 * @param dataDir 引擎数据目录
 * @param options 目标路径与时间
 * @returns 导出结果（路径、计数与字节数）
 * @throws {AppError} 路径不是绝对路径、扩展名不是 .pixdb 或写入失败时抛出
 */
export async function exportPixivData(
    database: AppDatabase,
    dataDir: string,
    options: PixivExportOptions = {},
): Promise<PixivExportResult> {
    const now = options.now ?? new Date()
    const requested = options.targetPath
    if (requested !== undefined) {
        if (!isAbsolute(requested)) {
            throw new AppError('BAD_REQUEST', '导出路径必须是绝对路径')
        }
        if (!requested.toLowerCase().endsWith('.pixdb')) {
            throw new AppError('BAD_REQUEST', '导出文件扩展名必须是 .pixdb')
        }
    }
    const stamp = timestampOf(now)
    const targetPath = requested ?? join(pixivExportDir(dataDir), `pixiv-${stamp}.pixdb`)
    mkdirSync(dirname(targetPath), { recursive: true })
    const counts = await writePixdb(database.handle, targetPath, now, {
        signal: options.signal,
        onProgress: options.onProgress,
    })
    // 作者/标签列表本来就是从作品聚合出来的，结果口径与界面总数保持一致；
    // 表本身仍是原样全量复制，导入后可继续聚合。
    const authorRow = database.handle
        .prepare(
            `SELECT COUNT(DISTINCT ${authorKeySql('')}) AS total
             FROM pixiv_illusts WHERE user_name <> ''`,
        )
        .get() as { total: number } | undefined
    const tagRow = database.handle
        .prepare(
            `SELECT COUNT(DISTINCT tag.value) AS total
             FROM pixiv_illusts AS w, json_each(w.tags_json) AS tag
             WHERE tag.value <> ''`,
        )
        .get() as { total: number } | undefined
    return {
        path: targetPath,
        works: counts.pixiv_illusts ?? 0,
        authors: authorRow?.total ?? 0,
        tags: tagRow?.total ?? 0,
        links: counts.pixiv_links ?? 0,
        marks: counts.pixiv_marks ?? 0,
        customTags: counts.pixiv_custom_tags ?? 0,
        bytes: statSync(targetPath).size,
    }
}

/**
 * 统计当前库里各表的行数，供导入预览与结果复验。
 *
 * @param database 应用数据库
 * @returns 表名到行数的映射
 */
export function readPixivTableCounts(database: AppDatabase): Record<string, number> {
    const counts: Record<string, number> = {}
    for (const table of PIXDB_TABLES) {
        counts[table] = countRows(database.handle, table)
    }
    return counts
}

/**
 * 在导入前备份 app.db。
 *
 * 先做 WAL 检查点再复制，避免备份文件缺少尚未落盘的事务。
 *
 * @param database 应用数据库
 * @param backupDir 备份目录
 * @param now 备份时间
 * @returns 备份文件绝对路径
 */
export function backupPixivDatabase(
    database: AppDatabase,
    backupDir: string,
    now: Date = new Date(),
): string {
    mkdirSync(backupDir, { recursive: true })
    try {
        database.handle.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    } catch {
        // 非 WAL 模式或检查点失败时仍复制当前文件，导入事务本身可回滚。
    }
    const path = join(backupDir, `app-${timestampOf(now)}.db`)
    copyFileSync(database.path, path)
    return path
}
