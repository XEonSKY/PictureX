/**
 * 生成包含 pack 物理版本的缩略图缓存键。
 *
 * 版本由引擎在读取 pack 时按文件大小与 mtime 生成；垃圾回收重写 pack 后
 * 版本变化，主进程内的旧缓存自然失效，不会再返回已被丢弃的图片。
 *
 * @param albumId 相册 ID
 * @param seq 资产序号
 * @param size 请求档位
 * @param revision 引擎返回的 pack 物理版本
 * @returns 缓存键
 */
export function thumbCacheKey(
    albumId: string,
    seq: number,
    size: number,
    revision: string,
): string {
    return `${albumId}:${String(seq)}:${String(size)}:${revision}`
}

/** 引擎缩略图响应中与字节相关的字段。 */
export interface ThumbPayload {
    /** 原始 JPEG 字节 */
    readonly bytes: Uint8Array | null
}

/**
 * 把引擎缩略图响应还原为原始字节。
 *
 * @param payload 引擎响应中的字节字段
 * @returns JPEG 字节；未返回字节时为空 Buffer
 */
export function decodeThumbPayload(payload: ThumbPayload): Buffer {
    return payload.bytes ? Buffer.from(payload.bytes) : Buffer.alloc(0)
}
