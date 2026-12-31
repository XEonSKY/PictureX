import type { AppDatabase } from '../database'
import { nowSeconds } from '../util/time'

/** 相册登记变更代次：新增、改路径或删除后递增，供只读索引判断是否需要重查相册列表。 */
let albumRegistryRevision = 0
/** 相册登记读缓存：按登记代次失效，列表与摘要规划复用同一数组快照。 */
const cachedAlbumRecords = new WeakMap<
    AppDatabase,
    { readonly revision: number; readonly records: readonly AlbumRecord[] }
>()

/**
 * 读取相册登记变更代次。
 *
 * @returns 当前代次
 */
export function getAlbumRegistryRevision(): number {
    return albumRegistryRevision
}

/**
 * 标记相册登记已变更。
 *
 * @returns 无
 */
export function bumpAlbumRegistryRevision(): void {
    albumRegistryRevision += 1
}

/** 相册类型（0.4.0 仅 normal / link 两种持久化形态）。 */
export type AlbumType = 'normal' | 'link'

/** 相册登记行（`app.db.albums` 最小字段）。 */
export interface AlbumRecord {
    /** 本地自增相册 ID */
    album_id: number
    /** normal 为相册根目录；link 为关联目录或逻辑相册占位地址 */
    path: string
    /** 相册类型 */
    type: AlbumType
    /** 显示名称 */
    name: string
    /** 创建时间（Unix 秒） */
    created_at: number
    /** 更新时间（Unix 秒） */
    updated_at: number
}

/** 散装媒体逻辑相册的固定路径占位。 */
export const looseAlbumPath = 'px-loose://global'

/**
 * 把数据库行规范为相册登记记录。
 *
 * @param row 原始行
 * @returns 相册记录
 */
function toAlbumRecord(row: Record<string, unknown>): AlbumRecord {
    return {
        album_id: Number(row['album_id']),
        path: String(row['path']),
        type: row['type'] === 'link' ? 'link' : 'normal',
        name: String(row['name']),
        created_at: Number(row['created_at']),
        updated_at: Number(row['updated_at']),
    }
}

/**
 * 列出全部相册登记（按 album_id 升序，即引入次序）。
 *
 * @param database 应用数据库
 * @returns 相册登记列表
 */
export function listAlbumRecords(database: AppDatabase): AlbumRecord[] {
    const cached = cachedAlbumRecords.get(database)
    if (cached?.revision === albumRegistryRevision) {
        return [...cached.records]
    }
    const rows = database
        .prepare(
            'SELECT album_id, path, type, name, created_at, updated_at FROM albums ORDER BY album_id',
        )
        .all() as Record<string, unknown>[]
    const records = rows.map(toAlbumRecord)
    cachedAlbumRecords.set(database, { revision: albumRegistryRevision, records })
    return [...records]
}

/**
 * 读取单个相册登记。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @returns 相册记录；不存在时为 undefined
 */
export function getAlbumRecord(database: AppDatabase, albumId: number): AlbumRecord | undefined {
    const cached = cachedAlbumRecords.get(database)
    if (cached?.revision === albumRegistryRevision) {
        return cached.records.find((record) => record.album_id === albumId)
    }
    // 代理读取先填充列表缓存，连续访问不同相册时只执行一次 SQL。
    listAlbumRecords(database)
    const filled = cachedAlbumRecords.get(database)
    if (filled?.revision === albumRegistryRevision) {
        return filled.records.find((record) => record.album_id === albumId)
    }
    const row = database
        .prepare(
            'SELECT album_id, path, type, name, created_at, updated_at FROM albums WHERE album_id = ?',
        )
        .get(albumId) as Record<string, unknown> | undefined
    return row === undefined ? undefined : toAlbumRecord(row)
}

/**
 * 新增相册登记并返回本地自增 `album_id`。
 *
 * @param database 应用数据库
 * @param input 路径、类型与名称
 * @returns 新相册 ID
 */
export function insertAlbumRecord(
    database: AppDatabase,
    input: { path: string; type: AlbumType; name: string; now?: number },
): number {
    const now = input.now ?? nowSeconds()
    const result = database
        .prepare(
            'INSERT INTO albums (path, type, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
        )
        .run(input.path, input.type, input.name, now, now)
    albumRegistryRevision += 1
    return Number(result.lastInsertRowid)
}

/**
 * 更新相册的显示名称与更新时间。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param name 新名称
 * @param now 更新时间（缺省当前秒）
 * @returns 无
 */
export function renameAlbumRecord(
    database: AppDatabase,
    albumId: number,
    name: string,
    now: number = nowSeconds(),
): void {
    database
        .prepare('UPDATE albums SET name = ?, updated_at = ? WHERE album_id = ?')
        .run(name, now, albumId)
    bumpAlbumRegistryRevision()
}

/**
 * 更新相册路径与更新时间。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param path 新路径
 * @param now 更新时间（缺省当前秒）
 * @returns 无
 */
/**
 * 公开接口。
 * @public
 */
export function updateAlbumPath(
    database: AppDatabase,
    albumId: number,
    path: string,
    now: number = nowSeconds(),
): void {
    database
        .prepare('UPDATE albums SET path = ?, updated_at = ? WHERE album_id = ?')
        .run(path, now, albumId)
    bumpAlbumRegistryRevision()
}

/**
 * 更新相册形态与更新时间。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param type 目标相册类型
 * @param now 更新时间（缺省当前秒）
 * @returns 无
 */
export function updateAlbumType(
    database: AppDatabase,
    albumId: number,
    type: AlbumType,
    now: number = nowSeconds(),
): void {
    database
        .prepare('UPDATE albums SET type = ?, updated_at = ? WHERE album_id = ?')
        .run(type, now, albumId)
    bumpAlbumRegistryRevision()
}

/**
 * 触碰相册更新时间。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param now 更新时间（缺省当前秒）
 * @returns 无
 */
/**
 * 公开接口。
 * @public
 */
export function touchAlbumRecord(
    database: AppDatabase,
    albumId: number,
    now: number = nowSeconds(),
): void {
    database.prepare('UPDATE albums SET updated_at = ? WHERE album_id = ?').run(now, albumId)
    bumpAlbumRegistryRevision()
}

/**
 * 按路径查找相册登记。
 *
 * @param database 应用数据库
 * @param path 相册路径
 * @returns 命中的第一条记录或 undefined
 */
export function findAlbumRecordByPath(
    database: AppDatabase,
    path: string,
): AlbumRecord | undefined {
    const row = database
        .prepare(
            'SELECT album_id, path, type, name, created_at, updated_at FROM albums WHERE path = ? ORDER BY album_id LIMIT 1',
        )
        .get(path) as Record<string, unknown> | undefined
    return row === undefined ? undefined : toAlbumRecord(row)
}

/**
 * 删除相册登记。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @returns 是否删除了记录
 */
export function deleteAlbumRecord(database: AppDatabase, albumId: number): boolean {
    const deleted =
        Number(database.prepare('DELETE FROM albums WHERE album_id = ?').run(albumId).changes) > 0
    if (deleted) {
        albumRegistryRevision += 1
    }
    return deleted
}
