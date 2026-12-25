import type { AppDatabase } from './data/database'
import { signMediaUrl } from '../renderer/contracts/signing'
import { fromUnixSeconds } from './data/util/time'

/** 相册列表行。 */
export interface AlbumRow {
    id: string
    name: string
    updated_at: number
    asset_count: number
    image_count: number
    video_count: number
    cover_asset_id: string | null
    cover_seq: number | null
    status: string
    pixiv_mode: number
    /** 相册形态：package 相册包 / linked 关联文件夹 */
    kind: string
    /** 相册根目录 */
    root_path: string
}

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

/** 资产列表行。 */
export interface AssetRow {
    global_id: string
    album_id: string
    seq: number
    kind: string
    width: number
    height: number
    taken_at: number | null
    favorite: number
    filename?: string
    /** 文件字节数，缺省时按 0 处理 */
    size?: number
    /** 入库时间戳，缺省时按 null 处理 */
    added_at?: number | null
    /** 删除时间戳，缺省时按 null 处理 */
    deleted_at?: number | null
    sort_value?: number
}

/** 媒体 URL 有效期：7 天。 */
const mediaUrlTtl = 7 * 24 * 60 * 60 * 1000

/** 签名地址缓存容量上限，避免长期运行无限增长。 */
const mediaUrlCacheLimit = 20_000

/** 签名地址缓存，命中时复用同一 URL 以便浏览器命中磁盘缓存。 */
const mediaUrlCache = new Map<string, { url: string; expiresAt: number }>()

/**
 * 生成资产媒体地址。
 *
 * 同一资产在一次运行内复用同一签名 URL，使渲染层可命中 HTTP 缓存。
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
    albumId: string,
    seq: number,
    kind: 'thumb' | 'original' | 'preview',
    size: ThumbTier = 256,
): string {
    // 缓存键必须区分 kind，否则同一资产的三种地址会互相覆盖；
    // 也要区分签名密钥，否则多实例或测试换密钥后会返回上一个密钥签的旧地址。
    const scope = mediaSecret.slice(0, 8)
    const key =
        kind === 'thumb'
            ? `${scope}:${kind}:${String(size)}:${albumId}:${String(seq)}`
            : `${scope}:${kind}:${albumId}:${String(seq)}`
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

/**
 * 判断文件名是否为 HEIC/HEIF。
 *
 * 扩展名大小写不敏感；查看器需要 JPEG 预览，渲染层拿不到可解码的原图。
 *
 * @param name 文件名或路径
 * @returns 是否为 HEIC/HEIF
 */
export function isHeicFilename(name: string): boolean {
    const dot = name.lastIndexOf('.')
    if (dot < 0) {
        return false
    }
    const ext = name.slice(dot + 1).toLowerCase()
    return ext === 'heic' || ext === 'heif'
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
    albumId: string,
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
    row: AssetRow,
): {
    id: string
    albumId: string
    seq: number
    filename: string
    kind: 'image' | 'video'
    width: number
    height: number
    takenAt: number | null
    /** 文件字节数；历史记录缺列时为 0 */
    size: number
    /** 入库时间戳；历史记录缺列时为 null */
    addedAt: number | null
    /** 移入回收站时间；未删除时为 null */
    deletedAt: number | null
    favorite: boolean
    thumbUrl: string
    thumbUrls: Partial<Record<number, string>>
    originalUrl: string
    /** 查看器可显示的原图预览地址；非 HEIC/HEIF 为 null */
    previewUrl: string | null
} {
    return {
        id: row.global_id,
        albumId: row.album_id,
        seq: row.seq,
        filename: row.filename ?? '',
        kind: row.kind === 'video' ? 'video' : 'image',
        width: row.width,
        height: row.height,
        takenAt: row.taken_at === null ? null : fromUnixSeconds(row.taken_at),
        size: row.size ?? 0,
        addedAt: row.added_at == null ? null : fromUnixSeconds(row.added_at),
        deletedAt: row.deleted_at == null ? null : fromUnixSeconds(row.deleted_at),
        favorite: row.favorite === 1,
        thumbUrl: buildMediaUrl(mediaSecret, row.album_id, row.seq, 'thumb'),
        thumbUrls: buildThumbUrls(
            mediaSecret,
            row.album_id,
            row.seq,
            Math.max(row.width, row.height),
        ),
        originalUrl: buildMediaUrl(mediaSecret, row.album_id, row.seq, 'original'),
        // Chromium 无法解码 HEIC/HEIF，只有这类文件额外给出 JPEG 预览地址。
        previewUrl: isHeicFilename(row.filename ?? '')
            ? buildMediaUrl(mediaSecret, row.album_id, row.seq, 'preview')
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
    albumId: string,
    seq: number,
): AssetRow | undefined {
    return database
        .prepare(
            `SELECT global_id, album_id, seq, filename, kind, width, height, size, taken_at,
                    added_at, deleted_at, favorite
             FROM assets
             WHERE album_id = ? AND seq = ?`,
        )
        .get(albumId, seq) as AssetRow | undefined
}
