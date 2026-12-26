import { averageHashFromRaw, loadSharp } from './image'

/** 小尺寸缩略图档位的长边。 */
const smallThumbnailSize = 64

/** 平均值哈希的采样边长，与哈希核心一致。 */
const averageHashSampleSize = 8

/**
 * 由 256 档缩略图字节派生 64 档缩略图。
 *
 * 输入已经是分析阶段唯一一次完整解码得到的 256 档 WebP，再次解码只花几毫秒，
 * 因此不必回到原图重新解码。
 *
 * @param thumbnail 256 档缩略图字节
 * @param quality WebP 质量
 * @returns 64 档 WebP 字节
 * @throws {Error} sharp 解码或编码失败时抛出
 */
export async function renderSmallThumbnail(thumbnail: Buffer, quality: number): Promise<Buffer> {
    const sharp = await loadSharp()
    return sharp(thumbnail)
        .resize(smallThumbnailSize, smallThumbnailSize, {
            fit: 'inside',
            withoutEnlargement: true,
        })
        .webp({ quality, effort: 0 })
        .toBuffer()
}

/**
 * 由 256 档缩略图字节派生 64 位平均值哈希。
 *
 * 先压到 8×8 灰度原始像素，再交给与 {@link averageHashFromRaw} 相同的位串核心，
 * 与按原图计算的哈希共用同一套算法。
 *
 * @param thumbnail 256 档缩略图字节
 * @returns 16 位小写十六进制哈希
 * @throws {Error} sharp 解码失败时抛出
 */
export async function computeThumbnailAverageHash(thumbnail: Buffer): Promise<string> {
    const sharp = await loadSharp()
    const raw = await sharp(thumbnail)
        .greyscale()
        .resize(averageHashSampleSize, averageHashSampleSize, { fit: 'fill' })
        .raw()
        .toBuffer()
    return averageHashFromRaw(raw)
}
