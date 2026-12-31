import { existsSync, mkdirSync, renameSync } from 'node:fs'
import { dirname } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { baselineFingerprint, baselineSql, baselineVersion } from './schema'
import { openSqliteDatabase, type SqliteDatabase } from './sqlite'
import { coreLogger } from '../util/logger'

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
    /** 忙等待毫秒，默认 5000 */
    busyTimeoutMs?: number
    /** 是否只读打开（查询 worker 等只读消费者使用；不执行建表与孤儿日志清理） */
    readOnly?: boolean
}

/** 应用数据库连接。 */
export type AppDatabase = SqliteDatabase

/**
 * 确保 `app.db` 结构与当前基线一致。
 *
 * @param db 连接
 * @returns 无
 * @throws {IncompatibleSchemaError} 结构版本或指纹不一致时抛出
 */
function ensureSchema(db: DatabaseSync): void {
    const { user_version: version } = db.prepare('PRAGMA user_version').get() as {
        user_version: number
    }
    if (version === baselineVersion) {
        let fingerprint: { value: string } | undefined
        try {
            fingerprint = db
                .prepare('SELECT value FROM kv WHERE key = ?')
                .get(SCHEMA_FINGERPRINT_KEY) as { value: string } | undefined
        } catch (error) {
            if (error instanceof Error && error.message.includes('no such table: kv')) {
                throw new IncompatibleSchemaError()
            }
            throw error
        }
        if (fingerprint?.value !== baselineFingerprint) {
            throw new IncompatibleSchemaError()
        }
        return
    }
    if (version !== baselineVersion) {
        if (version !== 0) {
            throw new IncompatibleSchemaError()
        }
        const tableCount = db
            .prepare(
                "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
            )
            .get() as { n: number }
        if (tableCount.n === 0) {
            db.exec(baselineSql)
            db.prepare('INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)').run(
                SCHEMA_FINGERPRINT_KEY,
                baselineFingerprint,
            )
            db.exec(`PRAGMA user_version = ${String(baselineVersion)}`)
            return
        }
        throw new IncompatibleSchemaError()
    }
}

/**
 * 把数据库主文件与伴随日志一并改名到备份路径。
 *
 * @param path 数据库路径
 * @param tag 备份标签
 * @returns 备份路径前缀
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
                // 还原失败时保留现场。
            }
        }
        throw error
    }
}

/**
 * 丢弃没有主库可依附的 WAL/SHM 残留，避免回放到新建的空库。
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
            // 改名失败不阻断启动。
        }
    }
}

/**
 * 判断错误是否来自损坏的数据库文件。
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
 * 打开 `app.db`（0.4.0 最小运行库）。
 *
 * 结构不兼容或文件损坏时把旧文件备份到旁路路径并重建空库。
 *
 * @param path `app.db` 路径
 * @param options 打开参数
 * @returns 应用数据库
 */
export function openAppDatabase(path: string, options: OpenDatabaseOptions = {}): AppDatabase {
    mkdirSync(dirname(path), { recursive: true })
    if (options.readOnly !== true) {
        discardOrphanJournals(path)
    }
    try {
        return createDatabaseConnection(path, options)
    } catch (error) {
        if (error instanceof IncompatibleSchemaError || isCorruptDatabaseError(error)) {
            const backup = moveDatabaseFiles(
                path,
                error instanceof IncompatibleSchemaError ? 'incompatible' : 'corrupt',
            )
            coreLogger.warn('Local app database rebuilt from backup', { backup })
            return createDatabaseConnection(path, options)
        }
        throw error
    }
}

/**
 * 建立连接并确保结构。
 *
 * @param path 数据库路径
 * @param options 打开参数
 * @returns 应用数据库
 */
function createDatabaseConnection(path: string, options: OpenDatabaseOptions): AppDatabase {
    const database = openSqliteDatabase(path, {
        busyTimeoutMs: options.busyTimeoutMs,
        readOnly: options.readOnly,
    })
    try {
        if (options.readOnly !== true) {
            ensureSchema(database.handle)
        }
    } catch (error) {
        database.close()
        throw error
    }
    return database
}
