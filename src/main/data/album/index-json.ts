import { existsSync, mkdirSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { albumIndexJsonSchema, AppError, type AlbumIndexJson } from '../../../renderer/contracts'
import { readJsonWithBackup, writeJsonAtomic } from '../util/atomic-json'
import { nowSeconds, toUnixSeconds } from '../util/time'

/** 相册设置与元信息文件名。 */
const ALBUM_INDEX_JSON_NAME = 'index.json'

/** 旧版相册清单文件名，仅用于一次性迁移。 */
const LEGACY_MANIFEST_NAME = 'album.json'

/**
 * 相册设置 JSON 路径。
 *
 * @param dataDir 相册数据目录
 * @returns index.json 绝对路径
 */
export function albumIndexJsonPath(dataDir: string): string {
    return join(dataDir, ALBUM_INDEX_JSON_NAME)
}

/**
 * 创建默认设置对象。
 *
 * @param options 基础字段
 * @returns 设置对象
 */
export function createAlbumIndexJson(options: {
    id: string
    name: string
    now?: number
}): AlbumIndexJson {
    const now = options.now ?? nowSeconds()
    return albumIndexJsonSchema.parse({
        id: options.id,
        name: options.name,
        formatVersion: 1,
        pixivMode: false,
        coverFileId: null,
        createdAt: now,
        updatedAt: now,
        revision: 0,
        maxFileId: 0,
        counts: { files: 0, tags: 0 },
        sequence: { next: 1, blockSize: 256, updatedAt: now },
        snapshot: { revision: 0, file: null, sha256: null, device: null },
        includedSegments: [],
    })
}

/**
 * 读取旧版数据库 meta 并转换为新设置字段。
 *
 * @param dataDir 相册数据目录
 * @returns 旧 meta 键值表
 */
function readLegacyMeta(dataDir: string): Map<string, string> {
    const result = new Map<string, string>()
    const path = join(dataDir, 'index.db')
    if (!existsSync(path)) {
        return result
    }
    let db: DatabaseSync | null = null
    try {
        db = new DatabaseSync(path)
        const table = db
            .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'meta'")
            .get() as { ok: number } | undefined
        if (!table) {
            return result
        }
        for (const row of db.prepare('SELECT key, value FROM meta').all() as {
            key: string
            value: string
        }[]) {
            result.set(row.key, row.value)
        }
    } catch {
        // 旧库损坏时仍可生成基础设置，后续索引库迁移会重建。
    } finally {
        db?.close()
    }
    return result
}

/**
 * 把旧版 album.json 与旧 meta 转换为 index.json。
 *
 * @param dataDir 相册数据目录
 * @returns 新设置对象
 */
function migrateLegacyAlbumJson(dataDir: string): AlbumIndexJson {
    const manifestPath = join(dataDir, LEGACY_MANIFEST_NAME)
    if (!existsSync(manifestPath)) {
        throw new AppError('NOT_FOUND', '未找到 index.json 或 album.json')
    }
    const raw = readJsonWithBackup<Record<string, unknown> | null>(manifestPath, null)
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new AppError('BAD_REQUEST', 'album.json 不是合法 JSON')
    }
    const meta = readLegacyMeta(dataDir)
    const countsRaw = meta.get('counts')
    let counts = { files: 0, tags: 0 }
    if (countsRaw) {
        try {
            const parsed = JSON.parse(countsRaw) as { assets?: unknown; tags?: unknown }
            counts = {
                files: Number.isFinite(Number(parsed.assets)) ? Number(parsed.assets) : 0,
                tags: Number.isFinite(Number(parsed.tags)) ? Number(parsed.tags) : 0,
            }
        } catch {
            counts = { files: 0, tags: 0 }
        }
    }
    const segmentsRaw = meta.get('included_segments')
    let includedSegments: AlbumIndexJson['includedSegments'] = []
    if (segmentsRaw) {
        try {
            const parsed = JSON.parse(segmentsRaw) as unknown
            if (Array.isArray(parsed)) {
                includedSegments = parsed.filter(
                    (item): item is AlbumIndexJson['includedSegments'][number] => {
                        const candidate = item as Record<string, unknown> | null
                        return (
                            candidate !== null &&
                            typeof candidate === 'object' &&
                            typeof candidate['device'] === 'string' &&
                            typeof candidate['file'] === 'string' &&
                            typeof candidate['sha256'] === 'string'
                        )
                    },
                )
            }
        } catch {
            includedSegments = []
        }
    }
    const now = nowSeconds()
    const createdAt = toUnixSeconds(Number(raw['createdAt'] ?? now))
    const updatedAt = toUnixSeconds(Number(meta.get('updated_at') ?? raw['updatedAt'] ?? now))
    const index = albumIndexJsonSchema.parse({
        id: raw['id'],
        name: raw['name'],
        formatVersion: 1,
        pixivMode: false,
        coverFileId: null,
        createdAt,
        updatedAt,
        revision: Number(meta.get('revision') ?? meta.get('snapshot_revision') ?? 0) || 0,
        maxFileId: Number(meta.get('max_asset_seq') ?? 0) || 0,
        counts,
        sequence: {
            next: Number(meta.get('sequence_next') ?? 1) || 1,
            blockSize: Number(meta.get('sequence_block_size') ?? 256) || 256,
            updatedAt: toUnixSeconds(Number(meta.get('sequence_updated_at') ?? 0)),
        },
        snapshot: {
            revision: Number(meta.get('snapshot_revision') ?? 0) || 0,
            file: meta.get('snapshot_file') ?? null,
            sha256: meta.get('snapshot_sha256') ?? null,
            device: meta.get('snapshot_device') ?? null,
        },
        includedSegments,
    })
    writeJsonAtomic(albumIndexJsonPath(dataDir), index)
    try {
        const legacyDir = join(dataDir, 'backup', 'legacy')
        mkdirSync(legacyDir, { recursive: true })
        renameSync(manifestPath, join(legacyDir, LEGACY_MANIFEST_NAME))
    } catch {
        // 只读介质上保留旧文件，index.json 已成功写入即可。
    }
    return index
}

/**
 * 读取相册设置与元信息；旧 album.json 自动迁移。
 *
 * @param dataDir 相册数据目录
 * @returns 设置对象
 */
export function readAlbumIndexJson(dataDir: string): AlbumIndexJson {
    const path = albumIndexJsonPath(dataDir)
    if (!existsSync(path)) {
        if (existsSync(join(dataDir, LEGACY_MANIFEST_NAME))) {
            return migrateLegacyAlbumJson(dataDir)
        }
        throw new AppError('NOT_FOUND', '未找到 index.json')
    }
    const raw = readJsonWithBackup<Record<string, unknown> | null>(path, null)
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new AppError('BAD_REQUEST', 'index.json 不是合法 JSON')
    }
    if (raw['formatVersion'] !== 1) {
        throw new AppError(
            'BAD_REQUEST',
            `相册格式版本 ${String(raw['formatVersion'])} 不受支持（需要 1）`,
        )
    }
    try {
        return albumIndexJsonSchema.parse(raw)
    } catch {
        throw new AppError('BAD_REQUEST', 'index.json 字段非法')
    }
}

/**
 * 原子写入相册设置。
 *
 * @param dataDir 相册数据目录
 * @param index 设置对象
 * @returns 无
 */
export function writeAlbumIndexJson(dataDir: string, index: AlbumIndexJson): void {
    writeJsonAtomic(albumIndexJsonPath(dataDir), index)
}

/**
 * 读取、修改并写回设置；自动刷新 updatedAt。
 *
 * @param dataDir 相册数据目录
 * @param updater 更新函数
 * @returns 更新后的设置
 */
export function updateAlbumIndexJson(
    dataDir: string,
    updater: (current: AlbumIndexJson) => AlbumIndexJson,
): AlbumIndexJson {
    const current = readAlbumIndexJson(dataDir)
    const next = albumIndexJsonSchema.parse({ ...updater(current), updatedAt: nowSeconds() })
    writeAlbumIndexJson(dataDir, next)
    return next
}
