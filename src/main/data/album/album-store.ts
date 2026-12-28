import { basename, dirname, join } from 'node:path'
import { statSync } from 'node:fs'
import type { AppDatabase } from '../database'
import {
    albumSchemaVersion,
    linkAlbumSchemaSql,
    normalAlbumSchemaSql,
} from '../database/album-schema'
import { openSqliteDatabase, type SqliteDatabase } from '../database/sqlite'
import { getAlbumRecord, type AlbumType } from './registry'

/** 相册内资产（files + file_exts 合并视图）。 */
export interface AlbumFileRow {
    /** 所属相册 ID */
    album_id: number
    /** 相册内资产序号 */
    file_id: number
    /** 相对存储键（文件名即 basename） */
    storage_key: string
    /** 由 storage_key 推导的文件名 */
    filename: string
    /** MIME 类型 */
    mime: string
    /** 媒体类型 */
    kind: 'image' | 'video'
    /** 字节数 */
    size: number
    /** 入库时间（Unix 秒） */
    added_at: number
    /** 是否收藏（0/1） */
    favorite: number
    /** 删除时间（Unix 秒） */
    deleted_at: number | null
    /** 宽度 */
    width: number
    /** 高度 */
    height: number
    /** 视频时长（毫秒） */
    duration_ms: number | null
    /** SHA-256 */
    sha256: string | null
    /** 感知哈希 */
    phash: string | null
    /** 拍摄时间（Unix 秒） */
    taken_at: number | null
    /** 扩展元数据 JSON */
    meta_json: string
}

/** 相册标签行。 */
export interface AlbumTagRow {
    /** 所属相册 ID */
    album_id: number
    /** 相册内标签 ID */
    tag_id: number
    /** 原始名称 */
    name: string
    /** 归一化键 */
    name_key: string
    /** 展示名 */
    display_name: string
    /** 多语言展示名 JSON */
    display_names: string
    /** 颜色 */
    color: string | null
    /** 创建时间（Unix 秒） */
    created_at: number
    /** 更新时间（Unix 秒） */
    updated_at: number
}

/** 新增资产输入。 */
export interface InsertAlbumFileInput {
    /** 资产序号 */
    file_id: number
    /** 存储键 */
    storage_key: string
    /** MIME */
    mime: string
    /** 媒体类型 */
    kind: 'image' | 'video'
    /** 字节数 */
    size: number
    /** 入库时间（Unix 秒） */
    added_at: number
    /** 是否收藏 */
    favorite?: number
    /** 删除时间 */
    deleted_at?: number | null
    /** 宽度 */
    width?: number
    /** 高度 */
    height?: number
    /** 视频时长（毫秒） */
    duration_ms?: number | null
    /** SHA-256 */
    sha256?: string | null
    /** 感知哈希 */
    phash?: string | null
    /** 拍摄时间（Unix 秒） */
    taken_at?: number | null
    /** 扩展元数据 JSON */
    meta_json?: string
}

/** 相册库连接（普通相册 `.px/index.db` 或数据根 `link.db` 的单册视图）。 */
export interface AlbumStore {
    /** 相册 ID */
    readonly albumId: number
    /** 相册类型 */
    readonly type: AlbumType
    /** 数据库路径 */
    readonly databasePath: string
    /** 统一连接 */
    readonly db: SqliteDatabase
    /**
     * 读取单册视图（临时视图 `album_files` 等统一带 `album_id`）。
     *
     * @param sql SQL 文本
     * @returns 预编译语句
     */
    prepare: SqliteDatabase['prepare']
    /**
     * 单册事务。
     *
     * @typeParam T 返回值类型
     * @param fn 事务体
     * @returns 事务体返回值
     */
    transaction: SqliteDatabase['transaction']
    /** 列出资产 */
    listFiles: (options?: {
        includeDeleted?: boolean
        deletedOnly?: boolean
        favoriteOnly?: boolean
    }) => AlbumFileRow[]
    /** 按主键批量读取资产，避免调用方先读整册再过滤 */
    listFilesByIds: (
        fileIds: readonly number[],
        options?: { activeOnly?: boolean; deletedOnly?: boolean },
    ) => AlbumFileRow[]
    /** 读取单个资产 */
    getFile: (fileId: number, includeDeleted?: boolean) => AlbumFileRow | undefined
    /** 按存储键查找资产 */
    findFileByStorageKey: (storageKey: string) => AlbumFileRow | undefined
    /** 新增资产 */
    insertFile: (input: InsertAlbumFileInput) => void
    /** 更新资产列 */
    updateFile: (
        fileId: number,
        patch: Partial<
            Pick<
                AlbumFileRow,
                'storage_key' | 'mime' | 'kind' | 'size' | 'added_at' | 'favorite' | 'deleted_at'
            >
        >,
    ) => void
    /** 更新扩展元数据列 */
    updateFileExt: (
        fileId: number,
        patch: Partial<
            Pick<
                AlbumFileRow,
                'width' | 'height' | 'duration_ms' | 'sha256' | 'phash' | 'taken_at' | 'meta_json'
            >
        >,
    ) => void
    /** 永久删除资产（扩展与标签级联；Pixiv 关联手动清理） */
    deleteFile: (fileId: number) => void
    /** 下一个可用资产序号 */
    nextFileId: () => number
    /** 活动资产数 */
    countActiveFiles: () => number
    /** 列出相册标签（不聚合计数，调用方按需聚合） */
    listTags: () => AlbumTagRow[]
    /** 读取单个标签 */
    getTag: (tagId: number) => AlbumTagRow | undefined
    /** 按 name_key 查找标签 */
    findTagByNameKey: (nameKey: string) => AlbumTagRow | undefined
    /** 新增标签 */
    insertTag: (input: {
        name: string
        name_key: string
        display_name: string
        display_names?: string
        color?: string | null
        created_at: number
        updated_at: number
    }) => number
    /** 更新标签 */
    updateTag: (
        tagId: number,
        patch: Partial<
            Pick<
                AlbumTagRow,
                'name' | 'name_key' | 'display_name' | 'display_names' | 'color' | 'updated_at'
            >
        >,
    ) => void
    /** 删除标签并移除其资产关联 */
    deleteTag: (tagId: number) => void
    /** 绑定资产标签 */
    attachTag: (fileId: number, tagId: number, createdAt: number) => void
    /** 解除资产标签 */
    detachTag: (fileId: number, tagId: number) => void
    /** 读取资产的标签 ID */
    listFileTagIds: (fileId: number) => number[]
    /** 读取标签关联的活动资产 ID */
    listTagFileIds: (tagId: number) => number[]
    /** 统计标签关联的活动资产数（COUNT，不读取全部行） */
    countTagFiles: (tagId: number) => number
    /** 单条语句批量设置收藏状态，返回受影响的行数 */
    setFavoriteBatch: (fileIds: readonly number[], favorite: number) => number
    /** 关闭底层连接引用（由连接缓存统一管理） */
    release: () => void
}

const stores = new Map<string, AlbumStore>()
const connections = new Map<string, SqliteDatabase>()

/** 只读扫描连接上限：跨相册/跨目录扫描时按 LRU 淘汰，避免长会话累积文件句柄。 */
const maxAlbumReadConnections = 16
/** 只读扫描连接空闲关闭阈值：超过后关闭句柄，下次扫描按需重开。 */
const albumReadConnectionIdleMs = 60_000
/** 只读扫描连接的空闲巡检间隔。 */
const albumReadConnectionSweepMs = 30_000

interface AlbumReadConnection {
    readonly db: SqliteDatabase
    lastUsedAt: number
}

/** 只读扫描连接：Pixiv 文件名匹配只读相册索引，不能给离线相册建目录或加写锁。 */
const readConnections = new Map<string, AlbumReadConnection>()
let readConnectionSweepTimer: ReturnType<typeof setInterval> | null = null

/** 相册库写入代次；Pixiv 等派生视图据此判断是否需要重建跨册镜像。 */
let storeWriteRevision = 0
/** 相册库标签写入代次：只影响 `file_tags` 派生的跨册镜像，不触发资产镜像重建。 */
let tagWriteRevision = 0
/** 每册的资产结构代次：Pixiv 镜像按册增量刷新，不因其它相册写入而重建整本。 */
const albumStructureRevisions = new Map<number, number>()
/** 每册的 Pixiv 本地匹配相关代次：只在文件名/收录状态变化时递增，收藏与尺寸变化不触发重扫。 */
const albumMatchRevisions = new Map<number, number>()
/** 每册的扩展元数据代次（宽高、哈希等）：匹配索引按节流刷新其中的尺寸信息。 */
const albumExtRevisions = new Map<number, number>()
/** 全局匹配代次信号：任一相册文件名/收录状态变化时递增，供本地匹配索引做 O(1) 快速判空。 */
let albumMatchSignalRevision = 0
/** 全局扩展元数据信号：任一相册宽高/哈希变化时递增。 */
let albumExtSignalRevision = 0
/** 每册的标签代次：只刷新发生标签变化的相册。 */
const albumTagRevisions = new Map<number, number>()

/**
 * 读取相册库写入代次。
 *
 * @param albumId 相册 ID；省略时返回全局代次
 * @returns 当前代次；每次资产、标签或相册级 Pixiv 表写入后递增
 */
export function getAlbumStoreRevision(albumId?: number): number {
    return albumId === undefined ? storeWriteRevision : (albumStructureRevisions.get(albumId) ?? 0)
}

/**
 * 读取相册的 Pixiv 本地匹配代次（文件名/收录状态变化时递增）。
 *
 * @param albumId 相册 ID
 * @returns 当前代次
 */
export function getAlbumMatchRevision(albumId: number): number {
    return albumMatchRevisions.get(albumId) ?? 0
}

/**
 * 读取相册的扩展元数据代次（宽高/哈希变化时递增）。
 *
 * @param albumId 相册 ID
 * @returns 当前代次
 */
export function getAlbumExtRevision(albumId: number): number {
    return albumExtRevisions.get(albumId) ?? 0
}

/**
 * 读取全局本地匹配信号：任一相册的匹配代次变化都会递增。
 *
 * @returns 当前信号值
 */
export function getAlbumMatchSignalRevision(): number {
    return albumMatchSignalRevision
}

/**
 * 读取全局扩展元数据信号：任一相册的扩展代次变化都会递增。
 *
 * @returns 当前信号值
 */
export function getAlbumExtSignalRevision(): number {
    return albumExtSignalRevision
}

/**
 * 递增相册的本地匹配代次。
 *
 * @param albumId 相册 ID
 * @returns 无
 */
function bumpAlbumMatchRevision(albumId: number): void {
    albumMatchRevisions.set(albumId, (albumMatchRevisions.get(albumId) ?? 0) + 1)
    albumMatchSignalRevision += 1
}

/**
 * 递增相册的扩展元数据代次。
 *
 * @param albumId 相册 ID
 * @returns 无
 */
function bumpAlbumExtRevision(albumId: number): void {
    albumExtRevisions.set(albumId, (albumExtRevisions.get(albumId) ?? 0) + 1)
    albumExtSignalRevision += 1
}

/**
 * 读取相册库标签写入代次。
 *
 * @param albumId 相册 ID；省略时返回全局代次
 * @returns 当前代次；每次资产标签或相册标签发生变化后递增
 */
export function getAlbumTagRevision(albumId?: number): number {
    return albumId === undefined ? tagWriteRevision : (albumTagRevisions.get(albumId) ?? 0)
}

/**
 * 递增标签写入代次。
 *
 * @param albumId 相册 ID
 * @returns 无
 */
function bumpAlbumTagRevision(albumId: number): void {
    tagWriteRevision += 1
    albumTagRevisions.set(albumId, (albumTagRevisions.get(albumId) ?? 0) + 1)
}

/**
 * 标记相册库已被外部写入。
 *
 * 绕过 AlbumStore 方法直接写库的路径（迁移、Pixiv 镜像回写）必须调用。
 *
 * @param albumId 相册 ID；提供时同时递增该册的结构代次
 * @returns 无
 */
export function bumpAlbumStoreRevision(albumId?: number): void {
    storeWriteRevision += 1
    if (albumId !== undefined) {
        albumStructureRevisions.set(albumId, (albumStructureRevisions.get(albumId) ?? 0) + 1)
    }
}

/**
 * 单册临时视图 SQL：普通相册补常量 `album_id`，link 数据库直接透传。
 *
 * @param albumId 相册 ID
 * @param type 相册类型
 * @returns 建视图语句
 */
function albumViewSql(albumId: number, type: AlbumType): string {
    const scope = type === 'link' ? 'album_id' : String(albumId)
    const columns = (table: string, list: string): string =>
        type === 'link'
            ? `SELECT album_id, ${list} FROM main.${table}`
            : `SELECT ${scope} AS album_id, ${list} FROM main.${table}`
    return `
DROP VIEW IF EXISTS temp.album_files;
DROP VIEW IF EXISTS temp.album_file_exts;
DROP VIEW IF EXISTS temp.album_tags;
DROP VIEW IF EXISTS temp.album_file_tags;
CREATE TEMP VIEW album_files AS ${columns(
        'files',
        type === 'link'
            ? 'rowid AS file_rowid, file_id, storage_key, mime, kind, size, added_at, sort_at, favorite, NULL AS deleted_at'
            : 'rowid AS file_rowid, file_id, storage_key, mime, kind, size, added_at, sort_at, favorite, deleted_at',
    )};
CREATE TEMP VIEW album_file_exts AS ${columns('file_exts', 'file_id, width, height, duration_ms, sha256, phash, taken_at, meta_json')};
CREATE TEMP VIEW album_tags AS ${columns('tags', 'tag_id, name, name_key, display_name, display_names, color, created_at, updated_at')};
CREATE TEMP VIEW album_file_tags AS ${columns('file_tags', 'file_id, tag_id, created_at')};
`
}

const fileSelectSql = `SELECT f.album_id, f.file_id, f.storage_key, f.mime, f.kind, f.size, f.added_at,
    f.favorite, f.deleted_at, COALESCE(e.width, 0) AS width, COALESCE(e.height, 0) AS height,
    e.duration_ms, e.sha256, e.phash, e.taken_at, COALESCE(e.meta_json, '{}') AS meta_json
    FROM album_files f LEFT JOIN album_file_exts e
      ON e.album_id = f.album_id AND e.file_id = f.file_id`

/**
 * 把 SQL 行规范为资产行（补 filename 派生字段）。
 *
 * @param row 原始行
 * @returns 资产行
 */
export function toAlbumFileRow(row: Record<string, unknown>): AlbumFileRow {
    const storageKey = String(row['storage_key'])
    return {
        album_id: Number(row['album_id']),
        file_id: Number(row['file_id']),
        storage_key: storageKey,
        filename: basename(storageKey.replaceAll('\\', '/')),
        mime: String(row['mime']),
        kind: row['kind'] === 'video' ? 'video' : 'image',
        size: Number(row['size'] ?? 0),
        added_at: Number(row['added_at'] ?? 0),
        favorite: Number(row['favorite'] ?? 0),
        deleted_at:
            row['deleted_at'] === null || row['deleted_at'] === undefined
                ? null
                : Number(row['deleted_at']),
        width: Number(row['width'] ?? 0),
        height: Number(row['height'] ?? 0),
        duration_ms:
            row['duration_ms'] === null || row['duration_ms'] === undefined
                ? null
                : Number(row['duration_ms']),
        sha256: typeof row['sha256'] === 'string' ? row['sha256'] : null,
        phash: typeof row['phash'] === 'string' ? row['phash'] : null,
        taken_at:
            row['taken_at'] === null || row['taken_at'] === undefined
                ? null
                : Number(row['taken_at']),
        meta_json: typeof row['meta_json'] === 'string' ? row['meta_json'] : '{}',
    }
}

/**
 * 把 SQL 行规范为标签行。
 *
 * @param row 原始行
 * @returns 标签行
 */
function toTagRow(row: Record<string, unknown>): AlbumTagRow {
    return {
        album_id: Number(row['album_id']),
        tag_id: Number(row['tag_id']),
        name: String(row['name']),
        name_key: String(row['name_key']),
        display_name: String(row['display_name']),
        display_names: typeof row['display_names'] === 'string' ? row['display_names'] : '{}',
        color: typeof row['color'] === 'string' ? row['color'] : null,
        created_at: Number(row['created_at'] ?? 0),
        updated_at: Number(row['updated_at'] ?? 0),
    }
}

/**
 * 构造资产写入语句的列与参数。
 *
 * @param store 相册库元信息
 * @param input 新资产
 * @returns SQL 与参数
 */
function insertFileStatement(
    store: AlbumStore,
    input: InsertAlbumFileInput,
): { sql: string; args: (string | number | null)[] } {
    if (store.type === 'link') {
        return {
            sql: `INSERT INTO main.files (album_id, file_id, storage_key, mime, kind, size, added_at, sort_at, favorite)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            args: [
                store.albumId,
                input.file_id,
                input.storage_key,
                input.mime,
                input.kind,
                input.size,
                input.added_at,
                input.taken_at ?? input.added_at,
                input.favorite ?? 0,
            ],
        }
    }
    return {
        sql: `INSERT INTO main.files (file_id, storage_key, mime, kind, size, added_at, sort_at, favorite, deleted_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [
            input.file_id,
            input.storage_key,
            input.mime,
            input.kind,
            input.size,
            input.added_at,
            input.taken_at ?? input.added_at,
            input.favorite ?? 0,
            input.deleted_at ?? null,
        ],
    }
}

/**
 * 构造扩展元数据写入语句。
 *
 * @param store 相册库元信息
 * @param fileId 资产序号
 * @param input 扩展元数据
 * @returns SQL 与参数
 */
function insertExtStatement(
    store: AlbumStore,
    fileId: number,
    input: InsertAlbumFileInput,
): { sql: string; args: (string | number | null)[] } {
    const values = [
        input.width ?? 0,
        input.height ?? 0,
        input.duration_ms ?? null,
        input.sha256 ?? null,
        input.phash ?? null,
        input.taken_at ?? null,
        input.meta_json ?? '{}',
    ]
    if (store.type === 'link') {
        return {
            sql: `INSERT INTO main.file_exts (album_id, file_id, width, height, duration_ms, sha256, phash, taken_at, meta_json)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            args: [store.albumId, fileId, ...values],
        }
    }
    return {
        sql: `INSERT INTO main.file_exts (file_id, width, height, duration_ms, sha256, phash, taken_at, meta_json)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [fileId, ...values],
    }
}

/**
 * 生成更新语句。
 *
 * @param store 相册库元信息
 * @param table 表名
 * @param patch 待更新列
 * @param fileId 资产序号
 * @returns SQL 与参数；无字段时返回 null
 */
function buildUpdate(
    store: AlbumStore,
    table: 'files' | 'file_exts' | 'tags',
    patch: Record<string, string | number | null>,
    keyValue: number,
    keyColumn = table === 'tags' ? 'tag_id' : 'file_id',
): { sql: string; args: (string | number | null)[] } | null {
    const entries = Object.entries(patch)
    if (entries.length === 0) {
        return null
    }
    const assignments = entries.map(([column]) => `${column} = ?`).join(', ')
    const args = entries.map(([, value]) => value)
    if (store.type === 'link') {
        return {
            sql: `UPDATE main.${table} SET ${assignments} WHERE album_id = ? AND ${keyColumn} = ?`,
            args: [...args, store.albumId, keyValue],
        }
    }
    return {
        sql: `UPDATE main.${table} SET ${assignments} WHERE ${keyColumn} = ?`,
        args: [...args, keyValue],
    }
}

/**
 * 删除单册旧连接缓存。
 *
 * @param databasePath 数据库路径
 * @returns 无
 */
function closeByPath(databasePath: string): void {
    for (const [key, store] of stores) {
        if (store.databasePath === databasePath) {
            stores.delete(key)
        }
    }
    const connection = connections.get(databasePath)
    if (connection) {
        connection.close()
        connections.delete(databasePath)
    }
    // 只读扫描连接同样持有该库句柄：不关闭会让 Windows 上的换盘/删库被占用。
    const readConnection = readConnections.get(databasePath)
    if (readConnection) {
        readConnection.db.close()
        readConnections.delete(databasePath)
    }
}

/**
 * 关闭空闲超过阈值的只读相册扫描连接；调用方保证此期间没有正在执行的扫描语句。
 *
 * @param now 当前时间（毫秒）；省略时取 Date.now()
 * @param idleMs 空闲关闭阈值（毫秒）
 * @returns 关闭的连接数
 */
export function closeIdleAlbumReadViews(
    now: number = Date.now(),
    idleMs: number = albumReadConnectionIdleMs,
): number {
    let closed = 0
    for (const [key, entry] of readConnections) {
        if (now - entry.lastUsedAt < idleMs) {
            continue
        }
        readConnections.delete(key)
        entry.db.close()
        closed += 1
    }
    if (readConnections.size === 0 && readConnectionSweepTimer !== null) {
        clearInterval(readConnectionSweepTimer)
        readConnectionSweepTimer = null
    }
    return closed
}

/**
 * 读取只读相册扫描连接的占用统计，供句柄审计与测试。
 *
 * @returns 当前打开数量与上限/空闲阈值
 */
export function albumReadConnectionStats(): {
    readonly open: number
    readonly maxOpen: number
    readonly idleCloseMs: number
} {
    return {
        open: readConnections.size,
        maxOpen: maxAlbumReadConnections,
        idleCloseMs: albumReadConnectionIdleMs,
    }
}

/**
 * 确保只读连接的定期空闲关闭已启动。
 *
 * @returns 无
 */
function ensureReadConnectionSweep(): void {
    if (readConnectionSweepTimer !== null) {
        return
    }
    readConnectionSweepTimer = setInterval(
        () => closeIdleAlbumReadViews(),
        albumReadConnectionSweepMs,
    )
    readConnectionSweepTimer.unref?.()
}

/**
 * 淘汰最久未使用的只读连接，把打开数量控制在句柄上限内。
 *
 * @returns 被淘汰的连接键；没有可淘汰项时为 null
 */
function evictOldestReadConnection(): string | null {
    if (readConnections.size < maxAlbumReadConnections) {
        return null
    }
    let oldestKey: string | null = null
    let oldestAt = Number.POSITIVE_INFINITY
    for (const [key, entry] of readConnections) {
        if (entry.lastUsedAt < oldestAt) {
            oldestAt = entry.lastUsedAt
            oldestKey = key
        }
    }
    if (oldestKey !== null) {
        const oldest = readConnections.get(oldestKey)
        readConnections.delete(oldestKey)
        oldest?.db.close()
    }
    return oldestKey
}

/**
 * 打开（或复用）相册库连接并绑定单册临时视图。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @returns 相册库
 * @throws {Error} 相册不存在时抛出
 */
export function openAlbumStore(database: AppDatabase, albumId: number): AlbumStore {
    const record = getAlbumRecord(database, albumId)
    if (!record) {
        throw new Error(`相册不存在：${String(albumId)}`)
    }
    const databasePath =
        record.type === 'normal'
            ? join(record.path, '.px', 'index.db')
            : join(dirname(database.path), 'link.db')
    const storeKey = `${databasePath}#${String(albumId)}`
    const cached = stores.get(storeKey)
    if (cached) {
        return cached
    }
    if (record.type === 'normal') {
        try {
            if (!statSync(record.path).isDirectory()) {
                throw new Error(`相册目录不可用：${record.path}`)
            }
        } catch (error) {
            if (error instanceof Error && error.message.startsWith('相册目录不可用')) {
                throw error
            }
            throw new Error(`相册目录不可用：${record.path}`)
        }
    }
    let db = connections.get(databasePath)
    if (!db) {
        db = openSqliteDatabase(databasePath, {
            schema: record.type === 'normal' ? normalAlbumSchemaSql : linkAlbumSchemaSql,
            schemaVersion: albumSchemaVersion,
        })
        connections.set(databasePath, db)
        db.handle.exec(albumViewSql(albumId, record.type))
    }
    if (record.type === 'normal') {
        db.handle.exec(albumViewSql(albumId, record.type))
    }
    const store: AlbumStore = {
        albumId,
        type: record.type,
        databasePath,
        db,
        prepare: (sql) => db.prepare(sql),
        transaction: (fn) => db.transaction(fn),
        listFiles: (options = {}) => {
            const conditions: string[] = []
            if (!options.includeDeleted) {
                conditions.push(
                    options.deletedOnly ? 'f.deleted_at IS NOT NULL' : 'f.deleted_at IS NULL',
                )
            } else if (options.deletedOnly) {
                conditions.push('f.deleted_at IS NOT NULL')
            }
            if (options.favoriteOnly) {
                conditions.push('f.favorite = 1')
            }
            if (store.type === 'link') {
                conditions.push('f.album_id = ?')
            }
            const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
            const rows = db
                .prepare(`${fileSelectSql} ${where} ORDER BY f.file_id ASC`)
                .all(...(store.type === 'link' ? [albumId] : [])) as Record<string, unknown>[]
            return rows.map(toAlbumFileRow)
        },
        listFilesByIds: (fileIds, options = {}) => {
            if (fileIds.length === 0) {
                return []
            }
            const ids = [...new Set(fileIds)].sort((left, right) => left - right)
            const result: AlbumFileRow[] = []
            const chunkSize = 500
            for (let start = 0; start < ids.length; start += chunkSize) {
                const chunk = ids.slice(start, start + chunkSize)
                const placeholders = chunk.map(() => '?').join(', ')
                const deletedCondition = options.deletedOnly
                    ? ' AND f.deleted_at IS NOT NULL'
                    : options.activeOnly
                      ? ' AND f.deleted_at IS NULL'
                      : ''
                const rows = db
                    .prepare(
                        `${fileSelectSql} WHERE f.album_id = ? AND f.file_id IN (${placeholders})${deletedCondition}
                         ORDER BY f.file_id ASC`,
                    )
                    .all(albumId, ...chunk) as Record<string, unknown>[]
                result.push(...rows.map(toAlbumFileRow))
            }
            return result
        },
        getFile: (fileId, includeDeleted = true) => {
            const row = db
                .prepare(
                    `${fileSelectSql} WHERE f.album_id = ? AND f.file_id = ?${includeDeleted ? '' : ' AND f.deleted_at IS NULL'}`,
                )
                .get(albumId, fileId) as Record<string, unknown> | undefined
            return row === undefined ? undefined : toAlbumFileRow(row)
        },
        findFileByStorageKey: (storageKey) => {
            const row = db
                .prepare(
                    `${fileSelectSql} WHERE f.album_id = ? AND f.storage_key = ?
                     ORDER BY CASE WHEN f.deleted_at IS NULL THEN 0 ELSE 1 END, f.file_id ASC LIMIT 1`,
                )
                .get(albumId, storageKey) as Record<string, unknown> | undefined
            return row === undefined ? undefined : toAlbumFileRow(row)
        },
        insertFile: (input) => {
            const file = insertFileStatement(store, input)
            db.prepare(file.sql).run(...file.args)
            const ext = insertExtStatement(store, input.file_id, input)
            db.prepare(ext.sql).run(...ext.args)
            bumpAlbumStoreRevision(albumId)
            bumpAlbumMatchRevision(albumId)
        },
        updateFile: (fileId, patch) => {
            const clean: Record<string, string | number | null> = {}
            for (const [key, value] of Object.entries(patch)) {
                if (value !== undefined && !(store.type === 'link' && key === 'deleted_at')) {
                    clean[key] = value as string | number | null
                }
            }
            const statement = buildUpdate(store, 'files', clean, fileId)
            if (statement) {
                db.prepare(statement.sql).run(...statement.args)
                bumpAlbumStoreRevision(albumId)
                if (clean['added_at'] !== undefined) {
                    const sortRow = db
                        .prepare(
                            'SELECT taken_at FROM album_file_exts WHERE album_id = ? AND file_id = ?',
                        )
                        .get(albumId, fileId) as { taken_at: number | null } | undefined
                    db.prepare(
                        'UPDATE main.files SET sort_at = ? WHERE album_id = ? AND file_id = ?',
                    ).run(sortRow?.taken_at ?? Number(clean['added_at']), albumId, fileId)
                }
                if (clean['storage_key'] !== undefined || clean['deleted_at'] !== undefined) {
                    bumpAlbumMatchRevision(albumId)
                }
            }
        },
        updateFileExt: (fileId, patch) => {
            const clean: Record<string, string | number | null> = {}
            for (const [key, value] of Object.entries(patch)) {
                if (value !== undefined) {
                    clean[key] = value as string | number | null
                }
            }
            if (Object.keys(clean).length === 0) {
                return
            }
            const exists = db
                .prepare('SELECT 1 AS ok FROM album_file_exts WHERE album_id = ? AND file_id = ?')
                .get(albumId, fileId)
            if (exists === undefined) {
                const ext = insertExtStatement(store, fileId, {
                    file_id: fileId,
                    storage_key: '',
                    mime: '',
                    kind: 'image',
                    size: 0,
                    added_at: 0,
                    ...patch,
                } as InsertAlbumFileInput)
                db.prepare(ext.sql).run(...ext.args)
                bumpAlbumStoreRevision(albumId)
                bumpAlbumExtRevision(albumId)
                return
            }
            const statement = buildUpdate(store, 'file_exts', clean, fileId)
            if (statement) {
                db.prepare(statement.sql).run(...statement.args)
                if (clean['taken_at'] !== undefined) {
                    db.prepare(
                        'UPDATE main.files SET sort_at = COALESCE(?, added_at) WHERE album_id = ? AND file_id = ?',
                    ).run(clean['taken_at'], albumId, fileId)
                }
                bumpAlbumStoreRevision(albumId)
                bumpAlbumExtRevision(albumId)
            }
        },
        deleteFile: (fileId) => {
            if (store.type === 'link') {
                db.prepare('DELETE FROM main.file_tags WHERE album_id = ? AND file_id = ?').run(
                    albumId,
                    fileId,
                )
                db.prepare('DELETE FROM main.file_exts WHERE album_id = ? AND file_id = ?').run(
                    albumId,
                    fileId,
                )
                db.prepare('DELETE FROM main.files WHERE album_id = ? AND file_id = ?').run(
                    albumId,
                    fileId,
                )
                bumpAlbumStoreRevision(albumId)
                bumpAlbumTagRevision(albumId)
                bumpAlbumMatchRevision(albumId)
                return
            }
            db.prepare('DELETE FROM main.file_tags WHERE file_id = ?').run(fileId)
            db.prepare('DELETE FROM main.file_exts WHERE file_id = ?').run(fileId)
            db.prepare('DELETE FROM main.files WHERE file_id = ?').run(fileId)
            bumpAlbumStoreRevision(albumId)
            bumpAlbumTagRevision(albumId)
            bumpAlbumMatchRevision(albumId)
        },
        nextFileId: () => {
            const row = (
                store.type === 'link'
                    ? db
                          .prepare(
                              'SELECT COALESCE(MAX(file_id), 0) AS max_id FROM main.files WHERE album_id = ?',
                          )
                          .get(albumId)
                    : db.prepare('SELECT COALESCE(MAX(file_id), 0) AS max_id FROM main.files').get()
            ) as { max_id: number }
            return Number(row.max_id) + 1
        },
        countActiveFiles: () => {
            const row = db
                .prepare(
                    'SELECT COUNT(*) AS c FROM album_files WHERE album_id = ? AND deleted_at IS NULL',
                )
                .get(albumId) as { c: number }
            return Number(row.c)
        },
        listTags: () => {
            const rows = db
                .prepare('SELECT * FROM album_tags WHERE album_id = ? ORDER BY tag_id ASC')
                .all(albumId) as Record<string, unknown>[]
            return rows.map(toTagRow)
        },
        getTag: (tagId) => {
            const row = db
                .prepare('SELECT * FROM album_tags WHERE album_id = ? AND tag_id = ?')
                .get(albumId, tagId) as Record<string, unknown> | undefined
            return row === undefined ? undefined : toTagRow(row)
        },
        findTagByNameKey: (nameKey) => {
            const row = db
                .prepare('SELECT * FROM album_tags WHERE album_id = ? AND name_key = ?')
                .get(albumId, nameKey) as Record<string, unknown> | undefined
            return row === undefined ? undefined : toTagRow(row)
        },
        insertTag: (input) => {
            const now = input.updated_at
            if (store.type === 'link') {
                const maxRow = db
                    .prepare(
                        'SELECT COALESCE(MAX(tag_id), 0) AS max_id FROM main.tags WHERE album_id = ?',
                    )
                    .get(albumId) as { max_id: number }
                const tagId = Number(maxRow.max_id) + 1
                db.prepare(
                    `INSERT INTO main.tags (album_id, tag_id, name, name_key, display_name, display_names, color, created_at, updated_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                ).run(
                    albumId,
                    tagId,
                    input.name,
                    input.name_key,
                    input.display_name,
                    input.display_names ?? '{}',
                    input.color ?? null,
                    input.created_at,
                    now,
                )
                bumpAlbumTagRevision(albumId)
                return tagId
            }
            const result = db
                .prepare(
                    `INSERT INTO main.tags (name, name_key, display_name, display_names, color, created_at, updated_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?)`,
                )
                .run(
                    input.name,
                    input.name_key,
                    input.display_name,
                    input.display_names ?? '{}',
                    input.color ?? null,
                    input.created_at,
                    now,
                )
            bumpAlbumTagRevision(albumId)
            return Number(result.lastInsertRowid)
        },
        updateTag: (tagId, patch) => {
            const clean: Record<string, string | number | null> = {}
            for (const [key, value] of Object.entries(patch)) {
                if (value !== undefined) {
                    clean[key] = value as string | number | null
                }
            }
            const statement = buildUpdate(store, 'tags', clean, tagId)
            if (statement) {
                db.prepare(statement.sql).run(...statement.args)
                bumpAlbumTagRevision(albumId)
            }
        },
        deleteTag: (tagId) => {
            if (store.type === 'link') {
                db.prepare('DELETE FROM main.file_tags WHERE album_id = ? AND tag_id = ?').run(
                    albumId,
                    tagId,
                )
                db.prepare('DELETE FROM main.tags WHERE album_id = ? AND tag_id = ?').run(
                    albumId,
                    tagId,
                )
                bumpAlbumTagRevision(albumId)
                return
            }
            db.prepare('DELETE FROM main.file_tags WHERE tag_id = ?').run(tagId)
            db.prepare('DELETE FROM main.tags WHERE tag_id = ?').run(tagId)
            bumpAlbumTagRevision(albumId)
        },
        attachTag: (fileId, tagId, createdAt) => {
            if (store.type === 'link') {
                db.prepare(
                    'INSERT OR IGNORE INTO main.file_tags (album_id, file_id, tag_id, created_at) VALUES (?, ?, ?, ?)',
                ).run(albumId, fileId, tagId, createdAt)
                bumpAlbumTagRevision(albumId)
                return
            }
            db.prepare(
                'INSERT OR IGNORE INTO main.file_tags (file_id, tag_id, created_at) VALUES (?, ?, ?)',
            ).run(fileId, tagId, createdAt)
            bumpAlbumTagRevision(albumId)
        },
        detachTag: (fileId, tagId) => {
            if (store.type === 'link') {
                db.prepare(
                    'DELETE FROM main.file_tags WHERE album_id = ? AND file_id = ? AND tag_id = ?',
                ).run(albumId, fileId, tagId)
                bumpAlbumTagRevision(albumId)
                return
            }
            db.prepare('DELETE FROM main.file_tags WHERE file_id = ? AND tag_id = ?').run(
                fileId,
                tagId,
            )
            bumpAlbumTagRevision(albumId)
        },
        listFileTagIds: (fileId) => {
            const rows = db
                .prepare(
                    'SELECT tag_id FROM album_file_tags WHERE album_id = ? AND file_id = ? ORDER BY tag_id',
                )
                .all(albumId, fileId) as { tag_id: number }[]
            return rows.map((row) => Number(row.tag_id))
        },
        listTagFileIds: (tagId) => {
            const rows = db
                .prepare(
                    `SELECT ft.file_id FROM album_file_tags ft
                     JOIN album_files f ON f.album_id = ft.album_id AND f.file_id = ft.file_id
                     WHERE ft.album_id = ? AND ft.tag_id = ? AND f.deleted_at IS NULL ORDER BY ft.file_id`,
                )
                .all(albumId, tagId) as { file_id: number }[]
            return rows.map((row) => Number(row.file_id))
        },
        countTagFiles: (tagId) => {
            const row = db
                .prepare(
                    `SELECT COUNT(*) AS c FROM album_file_tags ft
                     JOIN album_files f ON f.album_id = ft.album_id AND f.file_id = ft.file_id
                     WHERE ft.album_id = ? AND ft.tag_id = ? AND f.deleted_at IS NULL`,
                )
                .get(albumId, tagId) as { c: number } | undefined
            return Number(row?.c ?? 0)
        },
        setFavoriteBatch: (fileIds, favorite) => {
            const ids = [...new Set(fileIds)]
            if (ids.length === 0) {
                return 0
            }
            let changed = 0
            db.transaction(() => {
                const chunkSize = 500
                for (let start = 0; start < ids.length; start += chunkSize) {
                    const chunk = ids.slice(start, start + chunkSize)
                    const placeholders = chunk.map(() => '?').join(', ')
                    const result =
                        store.type === 'link'
                            ? db
                                  .prepare(
                                      `UPDATE main.files SET favorite = ? WHERE album_id = ? AND file_id IN (${placeholders})`,
                                  )
                                  .run(favorite, albumId, ...chunk)
                            : db
                                  .prepare(
                                      `UPDATE main.files SET favorite = ? WHERE file_id IN (${placeholders}) AND deleted_at IS NULL`,
                                  )
                                  .run(favorite, ...chunk)
                    changed += Number(result.changes)
                }
            })
            if (changed > 0) {
                bumpAlbumStoreRevision(albumId)
            }
            return changed
        },
        release: () => {
            // 连接由模块级缓存统一管理，单次调用不关闭共享连接。
        },
    }
    stores.set(storeKey, store)
    return store
}

/**
 * 打开只读相册视图，仅供文件名匹配等只读扫描使用。
 *
 * 目录离线、索引缺失或损坏时返回 null；不创建目录、不写 schema、不加写锁。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @returns 只读语句入口；不可读时为 null
 */
export function openAlbumReadView(
    database: AppDatabase,
    albumId: number,
): { prepare: SqliteDatabase['prepare'] } | null {
    const record = getAlbumRecord(database, albumId)
    if (!record) {
        return null
    }
    const databasePath =
        record.type === 'normal'
            ? join(record.path, '.px', 'index.db')
            : join(dirname(database.path), 'link.db')
    const now = Date.now()
    let entry = readConnections.get(databasePath)
    if (entry) {
        // 命中时刷新 LRU 顺序与空闲时间；语句仍由连接缓存统一管理。
        readConnections.delete(databasePath)
        entry.lastUsedAt = now
        readConnections.set(databasePath, entry)
    } else {
        if (record.type === 'normal') {
            try {
                if (!statSync(record.path).isDirectory()) {
                    return null
                }
            } catch {
                return null
            }
        }
        evictOldestReadConnection()
        let db: SqliteDatabase
        try {
            db = openSqliteDatabase(databasePath, {
                readOnly: true,
                queryOnly: false,
                foreignKeys: false,
            })
            db.handle.exec(albumViewSql(albumId, record.type))
            db.handle.exec('PRAGMA query_only = ON')
        } catch {
            return null
        }
        entry = { db, lastUsedAt: now }
        readConnections.set(databasePath, entry)
        ensureReadConnectionSweep()
    }
    const connection = entry
    return {
        prepare: (sql) => {
            // 每次准备语句都视为一次使用：空闲关闭不会回收正在扫描的连接。
            connection.lastUsedAt = Date.now()
            return connection.db.prepare(sql)
        },
    }
}

/**
 * 关闭某个普通相册库或 link 库的连接。
 *
 * @param databasePath 数据库绝对路径
 * @returns 无
 */
export function closeAlbumStoreByPath(databasePath: string): void {
    closeByPath(databasePath)
}

/**
 * 关闭全部相册库连接。
 *
 * @returns 无
 */
export function closeAllAlbumStores(): void {
    for (const connection of connections.values()) {
        connection.close()
    }
    for (const entry of readConnections.values()) {
        entry.db.close()
    }
    if (readConnectionSweepTimer !== null) {
        clearInterval(readConnectionSweepTimer)
        readConnectionSweepTimer = null
    }
    stores.clear()
    connections.clear()
    readConnections.clear()
}
