import { join } from 'node:path'
import type { AppDatabase } from '../database'
import type { AlbumIndexJson } from '../../../renderer/contracts'
import { bumpAlbumStoreRevision, getAlbumStoreRevision, openAlbumStore } from './album-store'
import { getAlbumRecord } from './registry'
import { readAlbumIndexJson, updateAlbumIndexJson } from './index-json'
import { nowSeconds } from '../util/time'

/** 相册级元数据补丁。 */
export type AlbumMetaPatch = Partial<
    Pick<
        AlbumIndexJson,
        | 'name'
        | 'pixivMode'
        | 'coverFileId'
        | 'revision'
        | 'maxFileId'
        | 'counts'
        | 'sequence'
        | 'snapshot'
        | 'includedSegments'
    >
>

/** link 相册元数据读缓存：按相册库写入代次失效，避免摘要反复读 album_meta。 */
const linkMetaCache = new Map<
    string,
    { readonly revision: number; readonly value: AlbumIndexJson }
>()

/**
 * 读取相册级元数据（普通相册来自 `.px/index.json`，link 来自 `link.db.album_meta`）。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @returns 元数据；相册不存在时返回 null
 */
export function readAlbumMeta(database: AppDatabase, albumId: number): AlbumIndexJson | null {
    const record = getAlbumRecord(database, albumId)
    if (!record) {
        return null
    }
    if (record.type === 'normal') {
        try {
            return readAlbumIndexJson(join(record.path, '.px'))
        } catch {
            return null
        }
    }
    const store = openAlbumStore(database, albumId)
    const cacheKey = `${database.path}|${String(albumId)}`
    const revision = getAlbumStoreRevision(albumId)
    const cached = linkMetaCache.get(cacheKey)
    if (cached?.revision === revision) {
        return cached.value
    }
    const row = store.db
        .prepare('SELECT * FROM main.album_meta WHERE album_id = ?')
        .get(albumId) as Record<string, unknown> | undefined
    const parse = <T>(value: unknown, fallback: T): T => {
        if (typeof value !== 'string') {
            return fallback
        }
        try {
            return JSON.parse(value) as T
        } catch {
            return fallback
        }
    }
    const now = nowSeconds()
    if (!row) {
        const empty: AlbumIndexJson = {
            album_id: albumId,
            name: record.name,
            formatVersion: 1,
            pixivMode: false,
            coverFileId: null,
            createdAt: record.created_at,
            updatedAt: record.updated_at,
            revision: 0,
            maxFileId: 0,
            counts: { files: 0, tags: 0 },
            sequence: { next: 1, blockSize: 256, updatedAt: now },
            snapshot: { revision: 0, file: null, sha256: null, device: null },
            includedSegments: [],
        }
        linkMetaCache.set(cacheKey, { revision, value: empty })
        return empty
    }
    const parsed: AlbumIndexJson = {
        album_id: albumId,
        name: record.name,
        formatVersion: 1,
        pixivMode: Number(row['pixiv_mode'] ?? 0) === 1,
        coverFileId:
            row['cover_file_id'] === null || row['cover_file_id'] === undefined
                ? null
                : Number(row['cover_file_id']),
        createdAt: record.created_at,
        updatedAt: record.updated_at,
        revision: Number(row['revision'] ?? 0),
        maxFileId: Number(row['max_file_id'] ?? 0),
        counts: parse(row['counts_json'], { files: 0, tags: 0 }),
        sequence: parse(row['sequence_json'], { next: 1, blockSize: 256, updatedAt: now }),
        snapshot: parse(row['snapshot_json'], {
            revision: 0,
            file: null,
            sha256: null,
            device: null,
        }),
        includedSegments: parse(row['included_segments_json'], []),
    }
    linkMetaCache.set(cacheKey, { revision, value: parsed })
    return parsed
}

/**
 * 更新相册级元数据。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param patch 待更新字段
 * @returns 更新后的元数据；相册不存在时返回 null
 */
export function writeAlbumMeta(
    database: AppDatabase,
    albumId: number,
    patch: AlbumMetaPatch,
): AlbumIndexJson | null {
    const record = getAlbumRecord(database, albumId)
    if (!record) {
        return null
    }
    if (record.type === 'normal') {
        try {
            const updated = updateAlbumIndexJson(join(record.path, '.px'), (current) => ({
                ...current,
                name: record.name,
                ...patch,
            }))
            bumpAlbumStoreRevision(albumId)
            return updated
        } catch {
            return null
        }
    }
    const store = openAlbumStore(database, albumId)
    const current = readAlbumMeta(database, albumId)
    if (!current) {
        return null
    }
    const next: AlbumIndexJson = { ...current, ...patch, album_id: albumId, name: record.name }
    store.db
        .prepare(
            `INSERT INTO main.album_meta (album_id, format_version, pixiv_mode, cover_file_id, revision, max_file_id,
                counts_json, sequence_json, snapshot_json, included_segments_json)
             VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(album_id) DO UPDATE SET
                format_version = excluded.format_version, pixiv_mode = excluded.pixiv_mode,
                cover_file_id = excluded.cover_file_id, revision = excluded.revision,
                max_file_id = excluded.max_file_id, counts_json = excluded.counts_json,
                sequence_json = excluded.sequence_json, snapshot_json = excluded.snapshot_json,
                included_segments_json = excluded.included_segments_json`,
        )
        .run(
            albumId,
            next.pixivMode ? 1 : 0,
            next.coverFileId,
            next.revision,
            next.maxFileId,
            JSON.stringify(next.counts),
            JSON.stringify(next.sequence),
            JSON.stringify(next.snapshot),
            JSON.stringify(next.includedSegments),
        )
    bumpAlbumStoreRevision(albumId)
    linkMetaCache.set(`${database.path}|${String(albumId)}`, {
        revision: getAlbumStoreRevision(albumId),
        value: next,
    })
    return next
}
