import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { albumIndexJsonSchema, AppError, type AlbumIndexJson } from '../../../renderer/contracts'
import { readJsonWithBackup, writeJsonAtomic } from '../util/atomic-json'
import { nowSeconds } from '../util/time'

/** 相册设置与元信息文件名。 */
const ALBUM_INDEX_JSON_NAME = 'index.json'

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
 * 创建默认相册设置。
 *
 * @param options 相册 ID、名称与时钟
 * @returns 设置对象
 */
export function createAlbumIndexJson(options: {
    albumId: number
    name: string
    now?: number
}): AlbumIndexJson {
    const now = options.now ?? nowSeconds()
    return albumIndexJsonSchema.parse({
        album_id: options.albumId,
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
 * 读取相册设置与元信息。
 *
 * @param dataDir 相册数据目录
 * @returns 设置对象
 * @throws {AppError} 文件缺失或字段非法时抛出
 */
export function readAlbumIndexJson(dataDir: string): AlbumIndexJson {
    const path = albumIndexJsonPath(dataDir)
    if (!existsSync(path)) {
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
