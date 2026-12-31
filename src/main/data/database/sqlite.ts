import { mkdirSync, renameSync, rmSync } from 'node:fs'
import { basename, dirname } from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import {
    isWriteSql,
    recordChanges,
    recordClose,
    recordCommit,
    recordOpen,
    recordRollback,
    recordSchemaApplied,
    recordStatement,
    writeMetricsEnabled,
} from './metrics'
import { getActiveDeviceProfile } from '../io/device-profile'

/** 统一 SQLite 连接（0.4.0：全部数据库固定回滚日志模式与同步事务边界）。 */
export interface SqliteDatabase {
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
    /** 本次打开是否执行了建表/升级脚本 */
    readonly schemaApplied?: boolean
}

/** 打开底层连接参数。 */
export interface OpenSqliteOptions {
    /** 建表语句（幂等） */
    schema?: string
    /** 忙等待毫秒，默认 5000 */
    busyTimeoutMs?: number
    /** 是否启用外键约束，默认 true */
    foreignKeys?: boolean
    /** 是否以只读模式打开；只读连接不会执行写 PRAGMA 与建表语句 */
    readOnly?: boolean
    /** 只读连接是否立即启用 query_only；需要临时视图的调用方先关闭，建视图后再启用 */
    queryOnly?: boolean
    /**
     * 结构版本。与 `PRAGMA user_version` 相等时跳过建表脚本。
     * 兼容基线为 0.4.0 正式版：版本不一致不做旧结构迁移——用户数据库
     * 备份为 `<path>.incompatible-<ts>.bak` 后按当前结构重建，派生缓存库（`*.cache.db`）直接重建；
     * 0.4.0 之后的 RC/正式版必须保持基线结构兼容或提供显式迁移，不能静默重建已发布数据。
     */
    schemaVersion?: number
    /**
     * 日志模式，默认 `delete`。仅允许数据根下的 `*.cache.db` 使用 `wal`；
     * 相册库与 `app.db`/`pixiv.db` 保持 `delete` 以维持单文件备份语义。
     */
    journalMode?: 'delete' | 'wal'
    /** 只读连接是否启用 mmap；省略时跟随当前介质配置（HDD/网络盘禁用） */
    mmapEnabled?: boolean
}

/**
 * 打开 SQLite 数据库并建立统一连接包装。
 *
 * 默认 `journal_mode=DELETE`；派生缓存库可显式选择 `wal`，其余库拒绝开启。
 *
 * @param path 数据库绝对路径
 * @param options 打开参数
 * @returns 数据库连接
 */
export function openSqliteDatabase(path: string, options: OpenSqliteOptions = {}): SqliteDatabase {
    const metricsLabel = basename(path)
    const journalMode = options.journalMode ?? 'delete'
    if (journalMode === 'wal' && !/\.cache\.db$/i.test(path)) {
        throw new RangeError(`仅 *.cache.db 允许 WAL：${path}`)
    }
    if (options.schema !== undefined && options.schemaVersion === undefined) {
        throw new TypeError(`使用 schema 时必须显式提供 schemaVersion：${path}`)
    }
    // 只读连接不得为缺失的离线相册目录创建任何父目录或文件。
    if (options.readOnly !== true) {
        mkdirSync(dirname(path), { recursive: true })
    }
    let db =
        options.readOnly === true
            ? new DatabaseSync(path, { readOnly: true })
            : new DatabaseSync(path)
    recordOpen(metricsLabel)
    /** 应用连接级 PRAGMA；重建后需对新连接重新执行同一套配置。 */
    const configure = (handle: DatabaseSync): void => {
        handle.exec(`PRAGMA busy_timeout = ${String(options.busyTimeoutMs ?? 5000)}`)
        if (options.readOnly !== true) {
            const modeRow = handle.prepare('PRAGMA journal_mode').get() as
                { journal_mode?: string } | undefined
            if (String(modeRow?.journal_mode ?? '').toLowerCase() !== journalMode) {
                handle.exec(`PRAGMA journal_mode = ${journalMode.toUpperCase()}`)
            }
            handle.exec('PRAGMA synchronous = NORMAL')
        }
        if ((options.foreignKeys ?? options.readOnly !== true) !== false) {
            handle.exec('PRAGMA foreign_keys = ON')
        }
        // 只读与读写连接都启用页缓存/内存临时表；只读连接再关闭写入并允许 mmap 顺序扫描。
        if (options.readOnly === true) {
            const mmapSize =
                (options.mmapEnabled ?? getActiveDeviceProfile().mmapEnabled) ? 134217728 : 0
            handle.exec(
                `PRAGMA cache_size = -32768; PRAGMA mmap_size = ${String(mmapSize)}; PRAGMA temp_store = MEMORY`,
            )
            if (options.queryOnly !== false) {
                handle.exec('PRAGMA query_only = ON')
            }
        } else {
            handle.exec('PRAGMA cache_size = -32768; PRAGMA temp_store = MEMORY')
        }
    }
    try {
        configure(db)
        let schemaApplied = false
        if (options.schema !== undefined && options.readOnly !== true) {
            const expectedVersion = options.schemaVersion
            if (expectedVersion === undefined) {
                throw new TypeError(`使用 schema 时必须显式提供 schemaVersion：${path}`)
            }
            const versionRow = db.prepare('PRAGMA user_version').get() as
                { user_version?: number } | undefined
            const currentVersion = Number(versionRow?.user_version ?? 0)
            if (currentVersion !== expectedVersion) {
                // 兼容基线为 0.4.0 正式版：不提供 0.4.0 之前旧结构的迁移/兼容分支。
                // 已有非空库版本不一致时按当前结构重建（用户库先备份，派生缓存库直接删），空库直接建表。
                const tableRow = db
                    .prepare(
                        "SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
                    )
                    .get() as { count?: number } | undefined
                const hasExistingTables = currentVersion !== 0 || Number(tableRow?.count ?? 0) > 0
                if (hasExistingTables) {
                    db.close()
                    resetIncompatibleDatabase(path)
                    db = new DatabaseSync(path)
                    recordOpen(metricsLabel)
                    configure(db)
                }
                db.exec(options.schema)
                db.exec(`PRAGMA user_version = ${String(expectedVersion)}`)
                schemaApplied = true
            }
        }
        if (schemaApplied) {
            recordSchemaApplied(metricsLabel)
        }
        return createHandle(db, path, schemaApplied)
    } catch (error) {
        try {
            db.close()
        } catch {
            // 重建前已关闭或连接失效时忽略关闭错误。
        }
        throw error
    }
}

/**
 * 重建不兼容结构的数据库文件：派生缓存库（`*.cache.db`）直接删除，
 * 其余数据库先改名备份为 `<path>.incompatible-<ts>.bak` 再按当前结构重建空库。
 *
 * @param path 数据库绝对路径
 * @returns 无
 */
function resetIncompatibleDatabase(path: string): void {
    for (const suffix of ['-wal', '-shm']) {
        try {
            rmSync(`${path}${suffix}`, { force: true })
        } catch {
            // 伴随文件不存在或已释放时忽略。
        }
    }
    if (/\.cache\.db$/i.test(path)) {
        rmSync(path, { force: true })
        return
    }
    const backup = `${path}.incompatible-${String(Date.now())}.bak`
    try {
        renameSync(path, backup)
    } catch {
        // 改名失败时退化为删除旧库再建；旧数据是否保留取决于文件系统权限。
        rmSync(path, { force: true })
    }
}

/**
 * 为已打开的连接建立带语句缓存的统一包装。
 *
 * @param db 底层连接
 * @param path 数据库路径
 * @param schemaApplied 是否执行了建表/升级脚本
 * @returns 统一数据库连接
 */
function createHandle(db: DatabaseSync, path: string, schemaApplied: boolean): SqliteDatabase {
    const metricsLabel = basename(path)
    const statementCacheLimit = 512
    const statements = new Map<string, StatementSync>()
    let inTransaction = false
    return {
        handle: db,
        path,
        schemaApplied,
        prepare: (sql) => {
            const cached = statements.get(sql)
            if (cached) {
                // 热读不改变 Map 顺序：命中即返回，避免每次查询 delete/set 带来的额外分配。
                return writeMetricsEnabled()
                    ? instrumentStatement(cached, sql, metricsLabel, () => inTransaction)
                    : cached
            }
            const statement = db.prepare(sql)
            statements.set(sql, statement)
            if (statements.size > statementCacheLimit) {
                const oldest = statements.keys().next().value
                if (oldest !== undefined) {
                    statements.delete(oldest)
                }
            }
            return writeMetricsEnabled()
                ? instrumentStatement(statement, sql, metricsLabel, () => inTransaction)
                : statement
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
                    throw new TypeError('transaction 不接受 async 回调，请改用同步语句')
                }
                db.exec('COMMIT')
                recordCommit(metricsLabel)
                return result
            } catch (error) {
                db.exec('ROLLBACK')
                recordRollback(metricsLabel)
                throw error
            } finally {
                inTransaction = false
            }
        },
        close: () => {
            statements.clear()
            db.close()
            recordClose(metricsLabel)
        },
    }
}

/**
 * 仅在计数器启用时包装写语句，记录调用次数与受影响行数。
 *
 * @param statement 原始预编译语句
 * @param sql SQL 文本
 * @param label 模块计数名
 * @param isInTransaction 当前是否处于显式事务
 * @returns 代理后的语句
 */
function instrumentStatement(
    statement: StatementSync,
    sql: string,
    label: string,
    isInTransaction: () => boolean,
): StatementSync {
    return new Proxy(statement, {
        get(target, property) {
            if (property === 'run') {
                return (...args: unknown[]) => {
                    recordStatement(label, sql)
                    const result = target.run(...(args as never[])) as {
                        changes?: number | bigint
                    }
                    if (isWriteSql(sql) && !isInTransaction()) {
                        recordCommit(label)
                    }
                    recordChanges(label, Number(result.changes ?? 0))
                    return result
                }
            }
            const value = Reflect.get(target, property, target) as unknown
            return typeof value === 'function' ? value.bind(target) : value
        },
    })
}
