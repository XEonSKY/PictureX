import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import {
    appendThumbsWithinLock,
    readThumb,
    rewriteThumbPack,
    thumbPackMagic,
    withThumbPackLock,
    type ThumbEntry,
} from '../../data/media/thumbs/pack'
import { loadSharp } from '../../data/media/image'
import { openSqliteDatabase, type SqliteDatabase } from '../../data/database/sqlite'
import { pixivCacheSchemaSql, type PixivCacheKind } from '../../data/database/cache-schema'
import { nowSeconds } from '../../data/util/time'

/** Pixiv 资料图片种类：旧公开类型保留，内部映射为目标缓存表。 */
export type ProfileImageKind = 'avatar' | 'cover' | 'thumb' | 'large' | 'original'

const PROFILE_AVATAR_SIZE = 128
const PROFILE_COVER_MAX_SIZE = 512
const PROFILE_LARGE_MAX_SIZE = 1200
const PROFILE_WEBP_QUALITY = 70
const maxEntryLength = 64 * 1024 * 1024

/** 索引中的单条记录。 */
export interface ProfileIndexItem {
    offset: number
    length: number
    crc32: number
    width: number
    height: number
    bytes: number
    fetchedAt: number
    lastAccess: number
}

interface CacheRow {
    cache_key: string
    part: number
    offset: number
    length: number
    crc32: number
    width: number
    height: number
    fetched_at: number
    last_access: number
}

function tableOf(kind: ProfileImageKind): PixivCacheKind {
    return kind === 'thumb' ? 'medium' : kind
}

function openCache(dataDir: string): SqliteDatabase {
    return openSqliteDatabase(join(dataDir, 'pixiv.cache.db'), { schema: pixivCacheSchemaSql })
}

function packFileName(kind: ProfileImageKind): string {
    const table = tableOf(kind)
    return table === 'ugoira' ? 'ugoira.pack' : `pixiv.${table}.pack`
}

function toItem(row: CacheRow): ProfileIndexItem {
    return {
        offset: row.offset,
        length: row.length,
        crc32: row.crc32,
        width: row.width,
        height: row.height,
        bytes: row.length,
        fetchedAt: row.fetched_at * 1000,
        lastAccess: row.last_access * 1000,
    }
}

/**
 * 解析资料图片缓存键（`profile/<kind>/<key>`）。
 *
 * @param key 协议缓存键
 * @returns 分区与缓存键；格式非法时为 null
 */
export function parseProfileCacheKey(
    key: string,
): { kind: ProfileImageKind; cacheKey: string } | null {
    const parts = key.split('/')
    if (parts.length === 3 && parts[0] === 'profile') {
        const kind = parts[1]
        const cacheKey = parts[2]
        if (
            (kind === 'avatar' ||
                kind === 'cover' ||
                kind === 'thumb' ||
                kind === 'large' ||
                kind === 'original') &&
            cacheKey &&
            cacheKey.length > 0
        ) {
            return { kind, cacheKey }
        }
        return null
    }
    return null
}

/**
 * 计算目标布局下图片 pack 的绝对路径。
 *
 * @param profileDir 引擎数据目录
 * @param kind 图片种类
 * @returns `cache/pixiv/<kind>.pack` 绝对路径
 */
export function profilePackPath(profileDir: string, kind: ProfileImageKind): string {
    return join(profileDir, 'cache', 'pixiv', packFileName(kind))
}

/**
 * 追加一张已编码的资料图片到 pixiv.cache.db 与对应 pack。
 *
 * @param options 写入参数
 * @returns 写入的索引条目
 */
export async function putProfileImage(options: {
    readonly profileDir: string
    readonly kind: ProfileImageKind
    readonly key: string
    readonly data: Buffer
    readonly width: number
    readonly height: number
    readonly fetchedAt?: number
    readonly lastAccess?: number
    readonly deferFlush?: boolean
}): Promise<ProfileIndexItem> {
    const dataDir = options.profileDir
    if (options.data.length > maxEntryLength) {
        throw new Error('单张资料图片超过最大条目长度')
    }
    const packPath = profilePackPath(dataDir, options.kind)
    mkdirSync(join(dataDir, 'cache', 'pixiv'), { recursive: true })
    if (!existsSync(packPath)) {
        writeFileSync(packPath, thumbPackMagic)
    }
    return withThumbPackLock(packPath, async () => {
        const entry = await appendThumbsWithinLock(packPath, [options.data])
        const written = entry[0] as ThumbEntry
        const fetchedAt = nowSeconds()
        const lastAccess =
            options.lastAccess === undefined ? fetchedAt : Math.floor(options.lastAccess / 1000)
        const table = tableOf(options.kind)
        const db = openCache(dataDir)
        try {
            db.prepare(
                `INSERT INTO ${table}
                    (cache_key, url, ext, source, part, offset, length, crc32, width, height,
                     fetched_at, last_access, updated_at)
                 VALUES (?, '', ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(cache_key) DO UPDATE SET part = 0, offset = excluded.offset,
                    length = excluded.length, crc32 = excluded.crc32, width = excluded.width,
                    height = excluded.height, fetched_at = excluded.fetched_at,
                    last_access = excluded.last_access, updated_at = excluded.updated_at`,
            ).run(
                options.key,
                options.kind === 'original' ? 'bin' : 'webp',
                options.kind === 'avatar' || options.kind === 'cover' ? 'profile' : 'online',
                written.offset,
                written.length,
                written.crc32,
                options.width,
                options.height,
                fetchedAt,
                lastAccess,
                fetchedAt,
            )
            refreshPackRow(db, table, packPath)
        } finally {
            db.close()
        }
        return {
            offset: written.offset,
            length: written.length,
            crc32: written.crc32,
            width: options.width,
            height: options.height,
            bytes: options.data.length,
            fetchedAt: fetchedAt * 1000,
            lastAccess: lastAccess * 1000,
        }
    })
}

function refreshPackRow(db: SqliteDatabase, table: string, packPath: string): void {
    const info = existsSync(packPath) ? statSync(packPath) : null
    db.prepare(
        `INSERT INTO packs (kind, part, fingerprint, updated_at) VALUES (?, 0, ?, ?)
         ON CONFLICT(kind, part) DO UPDATE SET fingerprint = excluded.fingerprint, updated_at = excluded.updated_at`,
    ).run(
        table,
        info ? `${String(info.size)}:${String(Math.floor(info.mtimeMs))}` : '0:0',
        nowSeconds(),
    )
}

/**
 * 读取索引条目。
 *
 * @param profileDir 引擎数据目录
 * @param kind 图片种类
 * @param key 缓存键
 * @returns 条目；不存在时为 null
 */
export function probeProfileImage(
    profileDir: string,
    kind: ProfileImageKind,
    key: string,
): ProfileIndexItem | null {
    const db = openCache(profileDir)
    try {
        const row = db
            .prepare(
                `SELECT cache_key, part, offset, length, crc32, width, height, fetched_at, last_access FROM ${tableOf(kind)} WHERE cache_key = ?`,
            )
            .get(key) as CacheRow | undefined
        return row ? toItem(row) : null
    } finally {
        db.close()
    }
}

/**
 * 按字节魔数判断图片 MIME。
 *
 * @param bytes 图片字节
 * @returns MIME 类型
 */
export function profileImageMime(bytes: Buffer): string {
    if (bytes.length >= 12 && bytes.toString('latin1', 0, 4) === 'RIFF') {
        return 'image/webp'
    }
    if (bytes[0] === 0xff && bytes[1] === 0xd8) {
        return 'image/jpeg'
    }
    if (bytes.length >= 4 && bytes[0] === 0x89 && bytes.toString('latin1', 1, 4) === 'PNG') {
        return 'image/png'
    }
    if (bytes.length >= 3 && bytes.toString('latin1', 0, 3) === 'GIF') {
        return 'image/gif'
    }
    if (bytes.length >= 8 && bytes.toString('latin1', 4, 8) === 'ftyp') {
        return 'video/mp4'
    }
    return 'application/octet-stream'
}

/**
 * 读取资料图片字节并校验 CRC。
 *
 * @param profileDir 引擎数据目录
 * @param kind 图片种类
 * @param key 缓存键
 * @returns 图片字节；不可读时为 null
 */
export async function readProfileImage(
    profileDir: string,
    kind: ProfileImageKind,
    key: string,
): Promise<Buffer | null> {
    const item = probeProfileImage(profileDir, kind, key)
    if (!item) {
        return null
    }
    try {
        return await readThumb(profilePackPath(profileDir, kind), item)
    } catch {
        return null
    }
}

/**
 * 刷新最近访问时间。
 *
 * @param profileDir 引擎数据目录
 * @param kind 图片种类
 * @param key 缓存键
 * @param now 当前时间（毫秒）
 * @returns 是否命中
 */
export function touchProfileImage(
    profileDir: string,
    kind: ProfileImageKind,
    key: string,
    now = Date.now(),
): boolean {
    const db = openCache(profileDir)
    try {
        const result = db
            .prepare(
                `UPDATE ${tableOf(kind)} SET last_access = ?, updated_at = ? WHERE cache_key = ?`,
            )
            .run(Math.floor(now / 1000), nowSeconds(), key)
        return Number(result.changes) > 0
    } finally {
        db.close()
    }
}

/** 资料图片规模。 */
export interface ProfilePackStats {
    readonly entries: number
    readonly bytes: number
}

/**
 * 统计资料图片规模。
 *
 * @param profileDir 引擎数据目录
 * @param kind 图片种类
 * @returns 条目数与字节数
 */
export function profilePackStats(profileDir: string, kind: ProfileImageKind): ProfilePackStats {
    const db = openCache(profileDir)
    try {
        const row = db
            .prepare(
                `SELECT COUNT(*) AS entries, COALESCE(SUM(length), 0) AS bytes FROM ${tableOf(kind)}`,
            )
            .get() as { entries: number; bytes: number }
        return { entries: Number(row.entries), bytes: Number(row.bytes) }
    } finally {
        db.close()
    }
}

async function rewriteKind(
    db: SqliteDatabase,
    dataDir: string,
    kind: ProfileImageKind,
): Promise<void> {
    const table = tableOf(kind)
    const packPath = profilePackPath(dataDir, kind)
    mkdirSync(join(dataDir, 'cache', 'pixiv'), { recursive: true })
    return withThumbPackLock(packPath, async () => {
        const rows = db
            .prepare(
                `SELECT cache_key, part, offset, length, crc32, width, height, fetched_at, last_access FROM ${table} ORDER BY offset ASC`,
            )
            .all() as unknown as CacheRow[]
        if (rows.length === 0) {
            writeFileSync(packPath, thumbPackMagic)
            refreshPackRow(db, table, packPath)
            return
        }
        const entries: ThumbEntry[] = rows.map((row) => ({
            offset: row.offset,
            length: row.length,
            crc32: row.crc32,
        }))
        const temporary = `${packPath}.${String(process.pid)}-${randomUUID()}.tmp`
        try {
            const rewritten = await rewriteThumbPack(packPath, temporary, entries)
            await rename(temporary, packPath)
            const update = db.prepare(
                `UPDATE ${table} SET offset = ?, length = ?, crc32 = ?, updated_at = ? WHERE cache_key = ?`,
            )
            rows.forEach((row, index) => {
                const entry = rewritten[index]
                if (entry) {
                    update.run(entry.offset, entry.length, entry.crc32, nowSeconds(), row.cache_key)
                }
            })
            refreshPackRow(db, table, packPath)
        } catch (error) {
            await rm(temporary, { force: true }).catch(() => undefined)
            throw error
        }
    })
}

/**
 * 按最近访问时间淘汰资料图片，直到占用回到配额内。
 *
 * @param profileDir 引擎数据目录
 * @param kind 图片种类
 * @param quotaBytes 配额字节
 * @param preserveKey 需要尽量保留的缓存键
 * @returns 删除的条目数
 */
export async function enforceProfileQuota(
    profileDir: string,
    kind: ProfileImageKind,
    quotaBytes: number,
    preserveKey?: string,
): Promise<number> {
    const dataDir = profileDir
    const db = openCache(dataDir)
    try {
        const table = tableOf(kind)
        const rows = db
            .prepare(`SELECT cache_key, last_access, length FROM ${table} ORDER BY last_access ASC`)
            .all() as { cache_key: string; last_access: number; length: number }[]
        let total = 0
        for (const row of rows) {
            total += row.length
        }
        if (total <= quotaBytes) {
            return 0
        }
        const lowWatermark = Math.max(1, Math.min(quotaBytes, Math.floor(quotaBytes * 0.8)))
        const removed: string[] = []
        let logical = total
        for (const row of rows) {
            if (logical <= lowWatermark) {
                break
            }
            if (row.cache_key === preserveKey) {
                continue
            }
            removed.push(row.cache_key)
            logical -= row.length
        }
        if (logical > quotaBytes && preserveKey !== undefined) {
            const preserved = rows.find((row) => row.cache_key === preserveKey)
            if (preserved && !removed.includes(preserveKey)) {
                removed.push(preserveKey)
            }
        }
        const remove = db.prepare(`DELETE FROM ${table} WHERE cache_key = ?`)
        db.transaction(() => {
            for (const key of removed) {
                remove.run(key)
            }
        })
        await rewriteKind(db, dataDir, kind)
        return removed.length
    } finally {
        db.close()
    }
}

/**
 * 删除指定的资料图片并重写 pack。
 *
 * @param profileDir 引擎数据目录
 * @param kind 图片种类
 * @param keys 待删除的缓存键
 * @returns 删除的条目数
 */
export async function removeProfileImages(
    profileDir: string,
    kind: ProfileImageKind,
    keys: readonly string[],
): Promise<number> {
    const dataDir = profileDir
    const db = openCache(dataDir)
    try {
        const table = tableOf(kind)
        const remove = db.prepare(`DELETE FROM ${table} WHERE cache_key = ?`)
        let removed = 0
        db.transaction(() => {
            for (const key of keys) {
                removed += Number(remove.run(key).changes)
            }
        })
        if (removed > 0) {
            await rewriteKind(db, dataDir, kind)
        }
        return removed
    } finally {
        db.close()
    }
}

/**
 * 清空某一类资料图片。
 *
 * @param profileDir 引擎数据目录
 * @param kind 图片种类
 * @returns 无
 */
export function clearProfilePack(profileDir: string, kind: ProfileImageKind): void {
    const dataDir = profileDir
    const db = openCache(dataDir)
    try {
        const table = tableOf(kind)
        db.prepare(`DELETE FROM ${table}`).run()
        db.prepare('DELETE FROM packs WHERE kind = ?').run(table)
        const packPath = profilePackPath(dataDir, kind)
        mkdirSync(join(dataDir, 'cache', 'pixiv'), { recursive: true })
        writeFileSync(packPath, thumbPackMagic)
    } finally {
        db.close()
    }
}

/** 编码结果。 */
export interface EncodedProfileImage {
    readonly data: Buffer
    readonly width: number
    readonly height: number
}

/**
 * 把上游头像/封面/缩略图统一编码成 WebP。
 *
 * @param kind 图片种类
 * @param input 上游原始字节
 * @returns 编码后的 WebP 与尺寸
 */
export async function encodeProfileImage(
    kind: ProfileImageKind,
    input: Buffer,
): Promise<EncodedProfileImage> {
    const sharp = await loadSharp()
    const pipeline = sharp(input, { animated: false }).rotate()
    const resized =
        kind === 'thumb'
            ? pipeline.webp({ quality: PROFILE_WEBP_QUALITY })
            : kind === 'large'
              ? pipeline
                    .resize({
                        width: PROFILE_LARGE_MAX_SIZE,
                        height: PROFILE_LARGE_MAX_SIZE,
                        fit: 'inside',
                        withoutEnlargement: true,
                    })
                    .webp({ quality: PROFILE_WEBP_QUALITY })
              : kind === 'avatar'
                ? pipeline
                      .resize(PROFILE_AVATAR_SIZE, PROFILE_AVATAR_SIZE, {
                          fit: 'cover',
                          position: 'attention',
                      })
                      .webp({ quality: PROFILE_WEBP_QUALITY })
                : kind === 'cover'
                  ? pipeline
                        .resize({
                            width: PROFILE_COVER_MAX_SIZE,
                            height: PROFILE_COVER_MAX_SIZE,
                            fit: 'inside',
                            withoutEnlargement: true,
                        })
                        .webp({ quality: PROFILE_WEBP_QUALITY })
                  : pipeline.webp({ quality: PROFILE_WEBP_QUALITY })
    const { data, info } = await resized.toBuffer({ resolveWithObject: true })
    return { data, width: info.width, height: info.height }
}
