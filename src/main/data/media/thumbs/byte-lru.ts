import { LruMap } from '../../util/lru'
import type { ThumbSize } from './paths'
import { thumbnailTiers } from '../../../../renderer/contracts/thumbnail-sizes'

interface ThumbBytesEntry {
    readonly revision: string
    readonly data: Buffer
}

/** 仅作磁盘/索引 miss 时的兜底，上限 32MB，避免与 Chromium 缓存重复占内存。 */
const maxBytes = 32 * 1024 * 1024
const maxEntries = 4096
const entries = new LruMap<string, ThumbBytesEntry>({
    maxEntries,
    maxBytes,
    sizeOf: (value) => value.data.length + 64,
})

function keyOf(cacheRoot: string, albumId: number, assetSeq: number, size: ThumbSize): string {
    return `${cacheRoot}|${String(albumId)}:${String(assetSeq)}:${String(size)}`
}

/** 读取内存兜底条目。 */
export function getCachedThumbBytes(
    cacheRoot: string,
    albumId: number,
    assetSeq: number,
    size: ThumbSize,
): { readonly revision: string; readonly data: Buffer } | null {
    return entries.get(keyOf(cacheRoot, albumId, assetSeq, size)) ?? null
}

/** 记录一次成功读取的缩略图字节（Buffer 引用，不复制）。 */
export function rememberThumbBytes(
    cacheRoot: string,
    albumId: number,
    assetSeq: number,
    size: ThumbSize,
    revision: string,
    data: Buffer,
): void {
    if (data.length > maxBytes) return
    entries.set(keyOf(cacheRoot, albumId, assetSeq, size), { revision, data })
}

/** 让某资产（或整个缓存根）的内存兜底失效。 */
export function invalidateThumbBytes(
    cacheRoot: string,
    albumId?: number,
    assetSeq?: number,
    size?: ThumbSize,
): void {
    if (albumId === undefined) {
        const prefix = `${cacheRoot}|`
        for (const key of [...entries.keys()]) {
            if (key.startsWith(prefix)) entries.delete(key)
        }
        return
    }
    if (assetSeq === undefined) {
        const prefix = `${cacheRoot}|${String(albumId)}:`
        for (const key of [...entries.keys()]) {
            if (key.startsWith(prefix)) entries.delete(key)
        }
        return
    }
    if (size !== undefined) {
        entries.delete(keyOf(cacheRoot, albumId, assetSeq, size))
        return
    }
    for (const sizeValue of thumbnailTiers) {
        entries.delete(keyOf(cacheRoot, albumId, assetSeq, sizeValue))
    }
}

/** 清空全部内存兜底（测试/清缓存）。 */
export function clearThumbByteCache(): void {
    entries.clear()
}

/** 诊断统计。 */
export function thumbByteCacheStats(): { entries: number; bytes: number } {
    let bytes = 0
    for (const value of entries.values()) bytes += value.data.length
    return { entries: entries.size, bytes }
}
