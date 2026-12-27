import type { AppDatabase } from './data/database'
import { openAlbumStore, type AlbumFileRow } from './data/album/album-store'
import { signMediaUrl } from '../renderer/contracts/signing'
import { fromUnixSeconds } from './data/util/time'

/** 相册状态字面量。 */
export type AlbumStatusValue = 'online' | 'offline' | 'readonly' | 'error'

/**
 * 规范化数据库中的相册状态字符串。
 *
 * @param value 数据库原始值
 * @returns 合法相册状态；未知值按在线处理
 */
export function toAlbumStatus(value: string): AlbumStatusValue {
    if (value === 'offline' || value === 'readonly' || value === 'error') {
        return value
    }
    return 'online'
}

/** 资产列表行（相册库权威行）。 */
export type AssetRow = AlbumFileRow

/**
 * 派生对外资产标识：`<album_id>:<file_id>`。
 *
 * @param albumId 相册 ID
 * @param fileId 资产序号
 * @returns 组合标识
 */
export function assetIdOf(albumId: number, fileId: number): string {
    return `${String(albumId)}:${String(fileId)}`
}

/** 媒体 URL 有效期：7 天。 */
const mediaUrlTtl = 7 * 24 * 60 * 60 * 1000

/** 签名地址缓存容量上限。 */
const mediaUrlCacheLimit = 20_000

/** 签名地址缓存，命中时复用同一 URL 以便浏览器命中磁盘缓存。 */
const mediaUrlCache = new Map<string, { url: string; expiresAt: number }>()

/**
 * 清理已签发的媒体 URL 缓存，使资产内容/缩略图变化后重新生成带新有效期的地址。
 *
 * @returns 无
 */
export function invalidateMediaUrlCache(): void {
    mediaUrlCache.clear()
}

/**
 * 生成资产媒体地址。
 *
 * @param mediaSecret 媒体签名密钥
 * @param albumId 相册 ID
 * @param seq 资产序号
 * @param kind 媒体类型
 * @param size 缩略图尺寸档位，仅 thumb 有效
 * @returns 签名后的 `pxasset://` 地址
 */
export function buildMediaUrl(
    mediaSecret: string,
    albumId: number,
    seq: number,
    kind: 'thumb' | 'original' | 'preview',
    size: ThumbTier = 256,
): string {
    const scope = mediaSecret.slice(0, 8)
    const key =
        kind === 'thumb'
            ? `${scope}:${kind}:${String(size)}:${String(albumId)}:${String(seq)}`
            : `${scope}:${kind}:${String(albumId)}:${String(seq)}`
    const now = Date.now()
    const cached = mediaUrlCache.get(key)
    if (cached && cached.expiresAt - now > 24 * 60 * 60 * 1000) {
        return cached.url
    }
    const url = signMediaUrl(
        mediaSecret,
        kind === 'thumb' ? { kind, albumId, seq, size } : { kind, albumId, seq },
        mediaUrlTtl,
    )
    if (mediaUrlCache.size >= mediaUrlCacheLimit) {
        const oldest = mediaUrlCache.keys().next().value
        if (oldest !== undefined) {
            mediaUrlCache.delete(oldest)
        }
    }
    mediaUrlCache.set(key, { url, expiresAt: now + mediaUrlTtl })
    return url
}

/** Chromium 无法直接显示、必须经协议层转码的图片扩展名。 */
const previewTranscodeExtensions = new Set([
    'heic',
    'heif',
    'tif',
    'tiff',
    'cr2',
    'cr3',
    'nef',
    'arw',
    'dng',
    'raf',
    'orf',
    'rw2',
])

/**
 * 判断文件名是否需要协议层转码预览。
 *
 * @param name 文件名或路径
 * @returns 需要转码时为 true
 */
export function needsPreviewTranscode(name: string): boolean {
    const dot = name.lastIndexOf('.')
    if (dot < 0) {
        return false
    }
    return previewTranscodeExtensions.has(name.slice(dot + 1).toLowerCase())
}

/** 缩略图阶梯：占位、网格、查看器与放大档。 */
export const thumbTiers = [64, 256, 1024, 2048, 4096] as const

/** 缩略图档位类型。 */
export type ThumbTier = (typeof thumbTiers)[number]

/**
 * 构建多档缩略图地址；超过原图尺寸的档位直接省略。
 *
 * @param mediaSecret 媒体签名密钥
 * @param albumId 相册 ID
 * @param seq 资产序号
 * @param maxSide 原图长边；缺省时不裁剪档位
 * @returns 档位到签名地址的映射
 */
export function buildThumbUrls(
    mediaSecret: string,
    albumId: number,
    seq: number,
    maxSide?: number,
): Partial<Record<number, string>> {
    const urls: Partial<Record<number, string>> = {}
    for (const tier of thumbTiers) {
        if (maxSide !== undefined && tier !== 64 && tier > maxSide) {
            continue
        }
        urls[tier] = buildMediaUrl(mediaSecret, albumId, seq, 'thumb', tier)
    }
    return urls
}

/**
 * 把资产行转换为摘要。
 *
 * @param mediaSecret 媒体签名密钥
 * @param row 资产行
 * @returns 资产摘要
 */
export function toAssetSummary(
    mediaSecret: string,
    row: AlbumFileRow,
): {
    id: string
    albumId: number
    seq: number
    filename: string
    kind: 'image' | 'video'
    width: number
    height: number
    takenAt: number | null
    size: number
    addedAt: number | null
    deletedAt: number | null
    favorite: boolean
    thumbUrl: string
    thumbUrls: Partial<Record<number, string>>
    originalUrl: string
    previewUrl: string | null
} {
    return {
        id: assetIdOf(row.album_id, row.file_id),
        albumId: row.album_id,
        seq: row.file_id,
        filename: row.filename,
        kind: row.kind,
        width: Math.max(1, row.width),
        height: Math.max(1, row.height),
        takenAt: row.taken_at === null ? null : fromUnixSeconds(row.taken_at),
        size: row.size,
        addedAt: row.added_at === null ? null : fromUnixSeconds(row.added_at),
        deletedAt: row.deleted_at === null ? null : fromUnixSeconds(row.deleted_at),
        favorite: row.favorite === 1,
        thumbUrl: buildMediaUrl(mediaSecret, row.album_id, row.file_id, 'thumb'),
        thumbUrls: buildThumbUrls(
            mediaSecret,
            row.album_id,
            row.file_id,
            Math.max(row.width, row.height),
        ),
        originalUrl: buildMediaUrl(mediaSecret, row.album_id, row.file_id, 'original'),
        previewUrl: needsPreviewTranscode(row.filename)
            ? buildMediaUrl(mediaSecret, row.album_id, row.file_id, 'preview')
            : null,
    }
}

/**
 * 读取单个资产行。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param seq 资产序号
 * @returns 资产行，不存在返回 undefined
 */
export function getAssetRow(
    database: AppDatabase,
    albumId: number,
    seq: number,
): AssetRow | undefined {
    return openAlbumStore(database, albumId).getFile(seq, true)
}
