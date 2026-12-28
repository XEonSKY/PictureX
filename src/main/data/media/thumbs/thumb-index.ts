/**
 * 进程内缩略图索引。
 *
 * 按相册懒加载 `thumbs.cache.db` 中全部 ready 行到内存，命中路径不再执行 SQL；
 * 写入/删除/GC/配额/清缓存通过显式失效保持与落盘索引一致。相册数按 LRU 限制。
 */
import { openThumbsCacheDatabase } from '../../database/thumbs'
import { LruMap } from '../../util/lru'
import type { ThumbSize } from './paths'

/** 内存索引条目。 */
export interface ThumbIndexEntry {
    readonly albumId: number
    readonly assetSeq: number
    readonly size: ThumbSize
    readonly part: number
    readonly offset: number
    readonly length: number
    readonly crc32: number
}

interface AlbumIndex {
    count: number
    readonly byAsset: Map<number, Map<ThumbSize, ThumbIndexEntry>>
}

/** 最多缓存 128 个相册；50 万条目 × 约 40B 估算封顶。 */
const albumIndexes = new LruMap<string, AlbumIndex>({
    maxEntries: 128,
    maxBytes: 64 * 1024 * 1024,
    sizeOf: (value) => value.count * 128,
})

function albumKey(cacheRoot: string, albumId: number): string {
    return `${cacheRoot}|${String(albumId)}`
}

/**
 * 从数据库加载一个相册的全部 ready 缩略图条目。
 *
 * @param cacheRoot 缓存根
 * @param albumId 相册 ID
 * @returns 相册索引
 */
function loadAlbumIndex(cacheRoot: string, albumId: number): AlbumIndex {
    const rows = openThumbsCacheDatabase(cacheRoot)
        .prepare(
            `SELECT asset_seq, size, part, offset, length, crc32 FROM thumbs
             WHERE album_id = ? AND state = 'ready'
               AND offset IS NOT NULL AND length IS NOT NULL AND crc32 IS NOT NULL`,
        )
        .all(albumId) as {
        asset_seq: number
        size: number
        part: number
        offset: number
        length: number
        crc32: number
    }[]
    const byAsset = new Map<number, Map<ThumbSize, ThumbIndexEntry>>()
    let count = 0
    for (const row of rows) {
        const entry: ThumbIndexEntry = {
            albumId,
            assetSeq: Number(row.asset_seq),
            size: Number(row.size) as ThumbSize,
            part: Number(row.part),
            offset: Number(row.offset),
            length: Number(row.length),
            crc32: Number(row.crc32),
        }
        let sizes = byAsset.get(entry.assetSeq)
        if (!sizes) {
            sizes = new Map()
            byAsset.set(entry.assetSeq, sizes)
        }
        sizes.set(entry.size, entry)
        count += 1
    }
    return { count, byAsset }
}

/**
 * 查询单个缩略图索引；相册首次访问时一次性加载全部条目。
 *
 * @param cacheRoot 缓存根
 * @param albumId 相册 ID
 * @param assetSeq 资产序号
 * @param size 档位
 * @returns 索引条目；未就绪/不存在时为 null
 */
export function getThumbIndexEntry(
    cacheRoot: string,
    albumId: number,
    assetSeq: number,
    size: ThumbSize,
): ThumbIndexEntry | null {
    const key = albumKey(cacheRoot, albumId)
    let album = albumIndexes.get(key)
    if (!album) {
        try {
            album = loadAlbumIndex(cacheRoot, albumId)
        } catch {
            return null
        }
        albumIndexes.set(key, album)
    }
    return album.byAsset.get(assetSeq)?.get(size) ?? null
}

/**
 * 仅查询已加载的相册索引，不触发数据库读取（同步摘要路径使用）。
 *
 * @param cacheRoot 缓存根
 * @param albumId 相册 ID
 * @param assetSeq 资产序号
 * @param size 档位
 * @returns 索引条目或 null
 */
export function peekThumbIndexEntry(
    cacheRoot: string,
    albumId: number,
    assetSeq: number,
    size: ThumbSize,
): ThumbIndexEntry | null {
    const album = albumIndexes.get(albumKey(cacheRoot, albumId))
    return album?.byAsset.get(assetSeq)?.get(size) ?? null
}

/**
 * 预加载相册索引，供列表摘要同步读取各档内容版本。
 *
 * @param cacheRoot 缓存根
 * @param albumId 相册 ID
 * @returns 无
 */
export function preloadThumbIndex(cacheRoot: string, albumId: number): void {
    if (albumIndexes.get(albumKey(cacheRoot, albumId))) {
        return
    }
    try {
        albumIndexes.set(albumKey(cacheRoot, albumId), loadAlbumIndex(cacheRoot, albumId))
    } catch {
        // 缓存库不可读时摘要使用无版本 URL，协议仍可按旧路径回退。
    }
}

/**
 * 条目内容版本：crc32 十六进制 + 长度。
 *
 * @param entry 索引条目
 * @returns 内容版本字符串
 */
export function thumbIndexRevision(entry: Pick<ThumbIndexEntry, 'crc32' | 'length'>): string {
    return `${Number(entry.crc32).toString(16)}-${String(entry.length)}`
}

/**
 * 用缓存根精确更新索引条目。
 *
 * @param cacheRoot 缓存根
 * @param entry 新条目
 * @returns 无
 */
export function setThumbIndexEntry(cacheRoot: string, entry: ThumbIndexEntry): void {
    const album = albumIndexes.get(albumKey(cacheRoot, entry.albumId))
    if (!album) {
        return
    }
    let sizes = album.byAsset.get(entry.assetSeq)
    if (!sizes) {
        sizes = new Map()
        album.byAsset.set(entry.assetSeq, sizes)
    }
    if (!sizes.has(entry.size)) {
        album.count += 1
    }
    sizes.set(entry.size, entry)
}

/**
 * 删除某资产在全部档位的内存条目。
 *
 * @param cacheRoot 缓存根
 * @param albumId 相册 ID
 * @param assetSeq 资产序号
 * @returns 无
 */
export function invalidateThumbIndexForAsset(
    cacheRoot: string,
    albumId: number,
    assetSeq: number,
): void {
    const album = albumIndexes.get(albumKey(cacheRoot, albumId))
    if (!album) {
        return
    }
    const sizes = album.byAsset.get(assetSeq)
    if (!sizes) {
        return
    }
    album.count -= sizes.size
    album.byAsset.delete(assetSeq)
}

/**
 * 清理某缓存根（可选相册、可选档位）的内存索引。
 *
 * @param cacheRoot 缓存根；省略时清空全部
 * @param albumId 相册 ID；省略时清理该缓存根全部相册
 * @param size 档位；省略时清理该资产全部档位
 * @returns 无
 */
export function invalidateThumbIndex(cacheRoot?: string, albumId?: number, size?: ThumbSize): void {
    if (cacheRoot === undefined) {
        albumIndexes.clear()
        return
    }
    if (albumId !== undefined) {
        const key = albumKey(cacheRoot, albumId)
        if (size === undefined) {
            albumIndexes.delete(key)
            return
        }
        const album = albumIndexes.get(key)
        if (!album) {
            return
        }
        for (const [assetSeq, sizes] of album.byAsset) {
            if (sizes.delete(size)) {
                album.count -= 1
            }
            if (sizes.size === 0) {
                album.byAsset.delete(assetSeq)
            }
        }
        return
    }
    const prefix = `${cacheRoot}|`
    for (const key of [...albumIndexes.keys()]) {
        if (!key.startsWith(prefix)) {
            continue
        }
        if (size === undefined) {
            albumIndexes.delete(key)
            continue
        }
        const album = albumIndexes.get(key)
        if (!album) {
            continue
        }
        for (const [assetSeq, sizes] of album.byAsset) {
            if (sizes.delete(size)) {
                album.count -= 1
            }
            if (sizes.size === 0) {
                album.byAsset.delete(assetSeq)
            }
        }
    }
}
