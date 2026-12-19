import { existsSync, mkdirSync, renameSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import { baselineFingerprint, baselineSql, baselineVersion } from './schema'
import { ensureThumbsAttached } from './thumbs'
import { normalizeDisplayKeys, parseDisplayNames } from '../tags/display-key'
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
    /**
     * 日志模式，默认 `wal`。
     *
     * `app.db` 只在本机 `userData` 内、且由写入队列串行写，WAL 不会遇到共享盘上的
     * 共享内存问题，同时省掉每次提交的 fsync（实测 320 次单行提交：WAL 5ms，
     * DELETE 2680ms）。相册包里的 index/sync/vectors 可能位于共享盘，固定用 DELETE。
     */
    journalMode?: 'wal' | 'delete'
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
    const tableCount = db
        .prepare(
            "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
        )
        .get() as { n: number }
    // 只有「全库没有任何业务表」才算新库：旧库可能没有 kv 但已有 albums/assets，
    // 若误套基线，`CREATE TABLE IF NOT EXISTS` 不会补缺失列，指纹写入后每次启动都跳过重建（ENG-18）。
    if (tableCount.n === 0 && version === baselineVersion) {
        db.exec(baselineSql)
        db.prepare('INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)').run(
            SCHEMA_FINGERPRINT_KEY,
            baselineFingerprint,
        )
        return
    }
    if (version !== baselineVersion || !hasKv) {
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
/**
 * 全局标签显示名索引表。
 *
 * 这张表不进 `baselineSql`：结构指纹按基线语句计算，把它写进基线会让已有数据库
 * 全部判为不兼容而备份重建。索引表只影响查询方式，每次打开时幂等创建，
 * 老库按现有显示名回填一次即可。
 */
const tagDisplayNameIndexSql = `
CREATE TABLE IF NOT EXISTS global_tag_names (
    tag_id TEXT NOT NULL,
    display_key TEXT NOT NULL,
    PRIMARY KEY (tag_id, display_key)
);
CREATE INDEX IF NOT EXISTS global_tag_names_key_idx ON global_tag_names (display_key);
`

const runtimeIndexSql = `
CREATE INDEX IF NOT EXISTS global_tags_name_key_idx ON global_tags (name_key);
CREATE INDEX IF NOT EXISTS global_tags_display_name_idx ON global_tags (display_name);
CREATE INDEX IF NOT EXISTS assets_album_kind_idx ON assets (album_id, deleted_at, kind);
`

/**
 * 建立并回填全局标签的显示名索引。
 *
 * 回填只补「完全没有索引行」的标签：已同步的标签不会重复写入，
 * 缺失行会在下次打开时自动补齐，避免历史库与新写入路径出现口径差。
 *
 * @param db 数据库连接
 * @returns 无
 */
function ensureTagDisplayNameIndex(db: DatabaseSync): void {
    db.exec(tagDisplayNameIndexSql)
    const rows = db
        .prepare(
            `SELECT g.id AS id, g.display_name AS display_name, g.display_names AS display_names
             FROM global_tags AS g
             WHERE NOT EXISTS (SELECT 1 FROM global_tag_names AS n WHERE n.tag_id = g.id)`,
        )
        .all() as { id: string; display_name: string; display_names: string }[]
    if (rows.length === 0) {
        return
    }
    const insert = db.prepare(
        'INSERT OR IGNORE INTO global_tag_names (tag_id, display_key) VALUES (?, ?)',
    )
    for (const row of rows) {
        for (const key of normalizeDisplayKeys(
            row.display_name,
            parseDisplayNames(row.display_names),
        )) {
            insert.run(row.id, key)
        }
    }
}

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
 * 从备份库恢复相册登记。
 *
 * 结构不符时整库会备份重建，新库是空的：相册登记一旦丢失，后续启动就找不到
 * 已存在的相册包。这里搬回相册身份与运行期字段（形态、数据目录、封面、Pixiv
 * 模式与时间戳），资产与索引仍在各相册包内，由打开相册时重建。
 *
 * @param backupPath 备份库路径前缀（不含扩展名）
 * @param database 新的应用数据库
 * @param dataRoot 数据根目录，用于推导缺失的相册数据目录
 * @returns 恢复的相册数
 */
function restoreAlbumRegistry(backupPath: string, database: AppDatabase, dataRoot: string): number {
    if (!existsSync(backupPath)) {
        return 0
    }
    let legacy: DatabaseSync | undefined
    try {
        legacy = new DatabaseSync(backupPath, { readOnly: true })
        // 备份库可能来自更早的结构：只读取实际存在的列，缺少的字段按默认值补齐。
        const available = new Set(
            (
                legacy.prepare('PRAGMA table_info(albums)').all() as unknown as {
                    name: string
                }[]
            ).map((column) => column.name),
        )
        const fields = [
            'id',
            'root_path',
            'name',
            'format_version',
            'revision',
            'capabilities_json',
            'status',
            'last_opened_at',
            'last_synced_at',
            'cover_seq',
            'pixiv_mode',
            'kind',
            'data_dir',
        ].filter((field) => available.has(field))
        if (!available.has('id') || !available.has('root_path')) {
            return 0
        }
        const rows = legacy
            .prepare(`SELECT ${fields.join(', ')} FROM albums`)
            .all() as unknown as Record<string, unknown>[]
        const insert = database.prepare(
            `INSERT OR IGNORE INTO albums (id, root_path, name, format_version, revision,
                capabilities_json, status, last_opened_at, last_synced_at, cover_seq,
                pixiv_mode, kind, data_dir)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        const numberOrNull = (value: unknown): number | null =>
            typeof value === 'number' && Number.isFinite(value) ? value : null
        let restored = 0
        for (const row of rows) {
            if (typeof row.id !== 'string' || typeof row.root_path !== 'string') {
                continue
            }
            const kind = typeof row.kind === 'string' ? row.kind : 'owned'
            // 关联相册的数据目录固定放在数据根 link 下：备份里为空时按 ID 重新推导，
            // 否则恢复后的相册会指向不存在的 `.px`，历史索引与缩略图索引全部失联。
            const storedDataDir = typeof row.data_dir === 'string' ? row.data_dir : ''
            const dataDir =
                storedDataDir.length > 0
                    ? storedDataDir
                    : kind === 'linked'
                      ? join(dataRoot, 'link', row.id)
                      : ''
            insert.run(
                row.id,
                row.root_path,
                typeof row.name === 'string' ? row.name : row.id,
                typeof row.format_version === 'number' ? row.format_version : 0,
                typeof row.revision === 'number' ? row.revision : 0,
                typeof row.capabilities_json === 'string' ? row.capabilities_json : '{}',
                typeof row.status === 'string' ? row.status : 'online',
                numberOrNull(row.last_opened_at),
                numberOrNull(row.last_synced_at),
                numberOrNull(row.cover_seq),
                typeof row.pixiv_mode === 'number' ? row.pixiv_mode : 0,
                kind,
                dataDir,
            )
            restored += 1
        }
        return restored
    } catch {
        // 备份库读不出来时保持空库：应用仍可用，用户可以重新登记相册。
        return 0
    } finally {
        legacy?.close()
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
            coreLogger.warn('Local database schema mismatch; rebuilt from backup', { backup })
            const rebuilt = createDatabaseConnection(path, options)
            // 只搬回相册身份，避免重建后相册列表整个消失。
            const restored = restoreAlbumRegistry(backup, rebuilt, dirname(path))
            if (restored > 0) {
                coreLogger.warn('Album registry restored from backup', { restored })
            }
            return rebuilt
        }
        if (!isCorruptDatabaseError(error)) {
            throw error
        }
        // 文件被截断或写成垃圾字节时备份现场并重建空库，让应用至少能启动，
        // 而不是让封面、缩略图与相册列表永久停留在报错状态。
        const backup = moveDatabaseFiles(path, 'corrupt')
        coreLogger.warn('Database file corrupted; rebuilt empty database from backup', { backup })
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
        db.exec(`PRAGMA journal_mode = ${(options.journalMode ?? 'wal').toUpperCase()}`)
        db.exec('PRAGMA synchronous = NORMAL')
        ensureSchema(db)
        db.exec(runtimeIndexSql)
        ensureTagDisplayNameIndex(db)
    } catch (error) {
        // 初始化失败时先关闭句柄，避免 Windows 上文件仍被占用而无法备份。
        db.close()
        throw error
    }

    /** 语句缓存上限：动态 IN 拼串会让缓存的 SQL 形态无限增长，超限后 LRU 淘汰。 */
    const statementCacheLimit = 512
    const statements = new Map<string, StatementSync>()
    let inTransaction = false

    const database: AppDatabase = {
        handle: db,
        path,
        prepare: (sql) => {
            const cached = statements.get(sql)
            if (cached) {
                // 命中后重插实现 LRU：Map 保持插入序，最新使用的排到末尾。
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
    ensureThumbsAttached(database)
    return database
}
