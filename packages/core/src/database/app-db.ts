import { existsSync, mkdirSync, renameSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import { baselineFingerprint, baselineSql, baselineVersion } from './schema'

/** 结构指纹在 `kv` 表里的键。 */
const SCHEMA_FINGERPRINT_KEY = 'schema_fingerprint'

/** 本地库结构与当前版本不一致；由打开入口捕获后备份重建。 */
class IncompatibleSchemaError extends Error {
    constructor() {
        super('本地数据库结构不属于当前版本')
        this.name = 'IncompatibleSchemaError'
    }
}

/** 打开数据库参数。 */
export interface OpenDatabaseOptions {
    /** 是否启用 WAL，默认 true */
    wal?: boolean
    /** 忙等待毫秒，默认 5000 */
    busyTimeoutMs?: number
}

/** 应用数据库。 */
export interface AppDatabase {
    /** 底层连接 */
    readonly handle: DatabaseSync
    /** 数据库路径 */
    readonly path: string
    /**
     * 获取预编译语句（带缓存）。
     *
     * @param sql SQL 文本
     * @returns 预编译语句
     */
    prepare: (sql: string) => StatementSync
    /**
     * 在立即事务中同步执行。
     *
     * @typeParam T 返回值类型
     * @param fn 事务体
     * @returns 事务体返回值
     */
    transaction: <T>(fn: () => T) => T
    /** 关闭连接 */
    close: () => void
}

/**
 * 确保数据库结构与当前基线一致。
 *
 * 不迁移任何旧库：空库直接建结构；已有库比对版本与结构指纹，
 * 不一致时抛错由打开入口备份重建。结构语句本身幂等，可重复执行。
 *
 * @param db 连接
 * @returns 无
 * @throws {IncompatibleSchemaError} 本地库属于其它结构版本时抛出
 */
function ensureSchema(db: DatabaseSync): void {
    const { user_version: version } = db.prepare('PRAGMA user_version').get() as {
        user_version: number
    }
    const hasKv =
        db
            .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'kv'")
            .get() !== undefined
    if (!hasKv && version === baselineVersion) {
        db.exec(baselineSql)
        db.prepare('INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)').run(
            SCHEMA_FINGERPRINT_KEY,
            baselineFingerprint,
        )
        return
    }
    if (version !== baselineVersion) {
        throw new IncompatibleSchemaError()
    }
    const fingerprint = db
        .prepare('SELECT value FROM kv WHERE key = ?')
        .get(SCHEMA_FINGERPRINT_KEY) as { value: string } | undefined
    if (fingerprint?.value !== baselineFingerprint) {
        throw new IncompatibleSchemaError()
    }
    db.exec(baselineSql)
}

/**
 * 运行时附加索引。
 *
 * 这些索引不进 `baselineSql`：结构指纹按基线语句计算，把索引写进基线会让
 * 已有数据库全部判为不兼容而备份重建。索引本身幂等且只影响查询计划，
 * 因此每次打开时单独执行，老库也能平滑拿到。
 */
const runtimeIndexSql = `
CREATE INDEX IF NOT EXISTS global_tags_name_key_idx ON global_tags (name_key);
CREATE INDEX IF NOT EXISTS global_tags_display_name_idx ON global_tags (display_name);
`

/**
 * 把数据库主文件与 WAL/SHM 一并改名到带标签的备份路径。
 *
 * 中途任一改名失败会把已经移动的文件还原，避免留下半套数据库。
 *
 * @param path 数据库路径
 * @param tag 备份标签，例如 corrupt
 * @returns 备份路径前缀
 * @throws {Error} 改名失败且无法还原时抛出
 */
function moveDatabaseFiles(path: string, tag: string): string {
    const backup = `${path}.${tag}-${String(Date.now())}`
    const moved: string[] = []
    try {
        for (const suffix of ['', '-wal', '-shm']) {
            const source = `${path}${suffix}`
            if (existsSync(source)) {
                renameSync(source, `${backup}${suffix}`)
                moved.push(suffix)
            }
        }
        return backup
    } catch (error) {
        for (const suffix of moved) {
            try {
                renameSync(`${backup}${suffix}`, `${path}${suffix}`)
            } catch {
                // 还原失败时保留现场，交由上层报错。
            }
        }
        throw error
    }
}

/**
 * 判断错误是否来自损坏的数据库文件。
 *
 * SQLite 在文件被截断、写入垃圾字节或磁盘写坏时抛出「file is not a database」
 * 或「database disk image is malformed」；这类情况可以安全备份后重建，
 * 权限、磁盘空间等问题则必须原样抛出，不能删用户数据。
 *
 * @param error 捕获到的错误
 * @returns 是否属于损坏类错误
 */
function isCorruptDatabaseError(error: unknown): boolean {
    if (!(error instanceof Error)) {
        return false
    }
    const message = error.message.toLowerCase()
    return (
        message.includes('file is not a database') ||
        message.includes('database disk image is malformed') ||
        message.includes('not a database')
    )
}

/**
 * 丢弃没有主库可依附的 WAL/SHM 残留。
 *
 * 用户可能只删掉 app.db 而留下崩溃时的 -wal/-shm；新建空库时若让 SQLite
 * 读到这些无主日志，可能把旧页回放到新库里。这里先把它们改名到旁路路径。
 *
 * @param path 数据库路径
 * @returns 无
 */
function discardOrphanJournals(path: string): void {
    if (existsSync(path)) {
        return
    }
    for (const suffix of ['-wal', '-shm']) {
        const source = `${path}${suffix}`
        if (!existsSync(source)) {
            continue
        }
        try {
            renameSync(source, `${source}.orphan-${String(Date.now())}`)
        } catch {
            // 改名失败时保持原样：下面打开空库仍可能成功，无需因此中断启动。
        }
    }
}

/**
 * 打开应用数据库。
 *
 * 旧结构的库不做迁移：整体备份后按当前结构重建。
 *
 * @param path `app.db` 路径
 * @param options 打开参数
 * @returns 应用数据库
 */
export function openAppDatabase(path: string, options: OpenDatabaseOptions = {}): AppDatabase {
    // 数据根目录可能被用户整体删除：先补齐父目录，否则 node:sqlite 会报
    // 「unable to open database file」，整次启动失败，封面与缩略图全部异常。
    mkdirSync(dirname(path), { recursive: true })
    discardOrphanJournals(path)
    try {
        return createDatabaseConnection(path, options)
    } catch (error) {
        if (error instanceof IncompatibleSchemaError) {
            const backup = moveDatabaseFiles(path, 'incompatible')
            console.warn(`[database] 本地库属于其它结构版本，已备份为 ${backup} 并按当前结构重建`)
            return createDatabaseConnection(path, options)
        }
        if (!isCorruptDatabaseError(error)) {
            throw error
        }
        // 文件被截断或写成垃圾字节时备份现场并重建空库，让应用至少能启动，
        // 而不是让封面、缩略图与相册列表永久停留在报错状态。
        const backup = moveDatabaseFiles(path, 'corrupt')
        console.warn(`[database] 数据文件损坏，已备份为 ${backup} 并重建空库`)
        return createDatabaseConnection(path, options)
    }
}

/**
 * 建立数据库连接并确保结构，不做任何备份与目录处理。
 *
 * @param path 数据库路径
 * @param options 打开参数
 * @returns 应用数据库
 * @throws {Error} 文件不可打开或结构初始化失败时抛出
 */
function createDatabaseConnection(path: string, options: OpenDatabaseOptions): AppDatabase {
    const db = new DatabaseSync(path)
    try {
        db.exec(`PRAGMA busy_timeout = ${String(options.busyTimeoutMs ?? 5000)}`)
        db.exec('PRAGMA foreign_keys = ON')
        if (options.wal !== false) {
            db.exec('PRAGMA journal_mode = WAL')
        }
        db.exec('PRAGMA synchronous = NORMAL')
        ensureSchema(db)
        db.exec(runtimeIndexSql)
    } catch (error) {
        // 初始化失败时先关闭句柄，避免 Windows 上文件仍被占用而无法备份。
        db.close()
        throw error
    }

    const statements = new Map<string, StatementSync>()
    let inTransaction = false

    return {
        handle: db,
        path,
        prepare: (sql) => {
            const cached = statements.get(sql)
            if (cached) {
                return cached
            }
            const statement = db.prepare(sql)
            statements.set(sql, statement)
            return statement
        },
        transaction: <T>(fn: () => T): T => {
            if (inTransaction) {
                return fn()
            }
            db.exec('BEGIN IMMEDIATE')
            inTransaction = true
            try {
                const result = fn()
                if (result instanceof Promise) {
                    // async 回调会在 COMMIT 之后继续执行，事务边界失去意义。
                    throw new TypeError('transaction 不接受 async 回调，请改用同步语句')
                }
                db.exec('COMMIT')
                return result
            } catch (error) {
                db.exec('ROLLBACK')
                throw error
            } finally {
                inTransaction = false
            }
        },
        close: () => {
            statements.clear()
            db.close()
        },
    }
}
