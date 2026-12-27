import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'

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
}

/**
 * 打开 SQLite 数据库并建立统一连接包装。
 *
 * 所有库统一 `journal_mode=DELETE`，不产生 `-wal`/`-shm` 伴随文件。
 *
 * @param path 数据库绝对路径
 * @param options 打开参数
 * @returns 数据库连接
 */
export function openSqliteDatabase(path: string, options: OpenSqliteOptions = {}): SqliteDatabase {
    // 只读连接不得为缺失的离线相册目录创建任何父目录或文件。
    if (options.readOnly !== true) {
        mkdirSync(dirname(path), { recursive: true })
    }
    const db =
        options.readOnly === true
            ? new DatabaseSync(path, { readOnly: true })
            : new DatabaseSync(path)
    try {
        db.exec(`PRAGMA busy_timeout = ${String(options.busyTimeoutMs ?? 5000)}`)
        if (options.readOnly !== true) {
            db.exec('PRAGMA journal_mode = DELETE')
            db.exec('PRAGMA synchronous = NORMAL')
        }
        if (options.foreignKeys !== false) {
            db.exec('PRAGMA foreign_keys = ON')
        }
        if (options.schema !== undefined && options.readOnly !== true) {
            db.exec(options.schema)
        }
    } catch (error) {
        db.close()
        throw error
    }
    const statementCacheLimit = 512
    const statements = new Map<string, StatementSync>()
    let inTransaction = false
    return {
        handle: db,
        path,
        prepare: (sql) => {
            const cached = statements.get(sql)
            if (cached) {
                statements.delete(sql)
                statements.set(sql, cached)
                return cached
            }
            const statement = db.prepare(sql)
            statements.set(sql, statement)
            if (statements.size > statementCacheLimit) {
                const oldest = statements.keys().next().value
                if (oldest !== undefined) {
                    statements.delete(oldest)
                }
            }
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
