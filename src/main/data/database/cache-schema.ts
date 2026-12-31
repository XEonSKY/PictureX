/**
 * 派生缓存库结构（0.4.0）：缩略图、视频与 Pixiv 缓存。
 *
 * 所有缓存库都只存索引；pack 文件名由表名（或所在表）与整数 `part` 推导，
 * 行内不保存任何文件名或绝对路径。
 */
import { thumbnailTiers } from '../../../renderer/contracts/thumbnail-sizes'

/** 缩略图尺寸档位（与 pack 文件族 `cache/thumbs/<size>px.<part>.pack` 对应）。 */
export const thumbCacheSizes = thumbnailTiers

/** 缩略图缓存库结构版本；修改 `thumbsCacheSchemaSql` 时必须同步递增。 */
export const THUMBS_CACHE_SCHEMA_VERSION = 1

/** `thumbs.cache.db` 完整结构。 */
export const thumbsCacheSchemaSql = `
CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS thumbs (
    album_id INTEGER NOT NULL,
    asset_seq INTEGER NOT NULL,
    size INTEGER NOT NULL,
    part INTEGER NOT NULL,
    offset INTEGER,
    length INTEGER,
    crc32 INTEGER,
    fingerprint TEXT,
    state TEXT NOT NULL,
    last_access INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    error TEXT,
    PRIMARY KEY (album_id, asset_seq, size)
);
CREATE INDEX IF NOT EXISTS thumbs_size_state_idx ON thumbs (size, state, last_access);
CREATE INDEX IF NOT EXISTS thumbs_lru_idx ON thumbs (last_access);
`

/** `video.cache.db` 完整结构。 */
/**
 * 公开接口。
 * @public
 */
export const videoCacheSchemaSql = `
CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS packs (
    kind TEXT NOT NULL,
    part INTEGER NOT NULL,
    fingerprint TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (kind, part)
);

CREATE TABLE IF NOT EXISTS frame (
    source_hash TEXT NOT NULL,
    param_key TEXT NOT NULL,
    part INTEGER NOT NULL,
    offset INTEGER NOT NULL,
    length INTEGER NOT NULL,
    crc32 INTEGER NOT NULL,
    width INTEGER NOT NULL,
    height INTEGER NOT NULL,
    last_access INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (source_hash, param_key)
);

CREATE TABLE IF NOT EXISTS sprite (
    source_hash TEXT NOT NULL,
    param_key TEXT NOT NULL,
    part INTEGER NOT NULL,
    offset INTEGER NOT NULL,
    length INTEGER NOT NULL,
    crc32 INTEGER NOT NULL,
    width INTEGER NOT NULL,
    height INTEGER NOT NULL,
    last_access INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (source_hash, param_key)
);

CREATE TABLE IF NOT EXISTS transcode (
    source_sha256 TEXT NOT NULL,
    param_fingerprint TEXT NOT NULL,
    width INTEGER NOT NULL,
    height INTEGER NOT NULL,
    duration_ms INTEGER NOT NULL,
    moov_front INTEGER NOT NULL DEFAULT 0,
    last_access INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (source_sha256, param_fingerprint)
);

CREATE INDEX IF NOT EXISTS frame_lru_idx ON frame (last_access);
CREATE INDEX IF NOT EXISTS sprite_lru_idx ON sprite (last_access);
CREATE INDEX IF NOT EXISTS transcode_lru_idx ON transcode (last_access);
`

/** 视频缓存库结构版本；修改 `videoCacheSchemaSql` 时必须同步递增。 */
export const VIDEO_CACHE_SCHEMA_VERSION = 1

/** Pixiv 缓存内容表名（也是 pack 种类与行类型分区）。 */
export const pixivCacheKinds = ['ugoira', 'medium', 'large', 'original', 'avatar', 'cover'] as const

/** Pixiv 缓存内容种类。 */
/**
 * 公开接口。
 * @public
 */
export type PixivCacheKind = (typeof pixivCacheKinds)[number]

const pixivCacheEntryTablesSql = pixivCacheKinds
    .map(
        (kind) => `
CREATE TABLE IF NOT EXISTS ${kind} (
    cache_key TEXT PRIMARY KEY,
    url TEXT,
    ext TEXT,
    source TEXT,
    part INTEGER NOT NULL,
    offset INTEGER NOT NULL,
    length INTEGER NOT NULL,
    crc32 INTEGER NOT NULL,
    width INTEGER NOT NULL,
    height INTEGER NOT NULL,
    fetched_at INTEGER NOT NULL,
    last_access INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ${kind}_lru_idx ON ${kind} (last_access);
`,
    )
    .join('')

/** `pixiv.cache.db` 完整结构。 */
/**
 * 公开接口。
 * @public
 */
export const pixivCacheSchemaSql = `
CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS cache_kv (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS packs (
    kind TEXT NOT NULL,
    part INTEGER NOT NULL,
    fingerprint TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (kind, part)
);
${pixivCacheEntryTablesSql}
`

/** Pixiv 缓存库结构版本；修改 `pixivCacheSchemaSql` 时必须同步递增。 */
export const PIXIV_CACHE_SCHEMA_VERSION = 1
