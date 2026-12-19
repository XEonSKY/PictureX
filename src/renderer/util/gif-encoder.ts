/**
 * 极简 GIF89a 编码器：把若干 RGBA 帧编码成一个动图。
 *
 * 调色板量化与索引映射交给 gifenc，透明像素统一映射到保留的透明色索引。
 */

import { GIFEncoder, applyPalette, quantize } from 'gifenc'

/** 一帧输入。 */
export interface GifFrameInput {
    /** RGBA 像素，长度必须为 width × height × 4 */
    data: Uint8ClampedArray
    /** 显示时长（毫秒） */
    delayMs: number
}

/** 编码选项。 */
export interface GifEncodeOptions {
    /** 全局调色板最多颜色数，2–255，默认 255（留一格给透明） */
    maxColors?: number
    /** 循环次数：0 表示无限循环（默认）；传 -1 不写循环扩展 */
    loop?: number
    /** 是否保留透明像素，默认 true */
    transparent?: boolean
}

/** 量化采样上限：再大的图也只取这么多像素参与调色板统计。 */
const SAMPLE_LIMIT = 8192

/**
 * 收集量化样本：透明像素按需跳过，每帧最多取 SAMPLE_LIMIT 个。
 *
 * @param frames 帧数据
 * @param transparent 是否保留透明
 * @returns RGBA 布局的样本与是否含透明像素
 */
function collectSamples(
    frames: readonly GifFrameInput[],
    transparent: boolean,
): { samples: Uint8ClampedArray; hasAlpha: boolean } {
    const samples: number[] = []
    let hasAlpha = false
    for (const frame of frames) {
        const total = Math.floor(frame.data.length / 4)
        const step = Math.max(1, Math.ceil(total / SAMPLE_LIMIT))
        for (let index = 0; index < total; index += step) {
            const offset = index * 4
            const alpha = frame.data[offset + 3] ?? 255
            if (alpha < 128) {
                hasAlpha = true
                if (transparent) {
                    continue
                }
            }
            samples.push(
                frame.data[offset] ?? 0,
                frame.data[offset + 1] ?? 0,
                frame.data[offset + 2] ?? 0,
                255,
            )
        }
    }
    if (samples.length === 0) {
        // 全透明或空样本时给一个占位色，保证调色板非空。
        samples.push(0, 0, 0, 255)
    }
    return { samples: Uint8ClampedArray.from(samples), hasAlpha }
}

/**
 * 把若干帧编码成 GIF89a。
 *
 * @param width 画布宽（像素）
 * @param height 画布高（像素）
 * @param frames 帧数据与时长
 * @param options 编码选项
 * @returns GIF 字节
 * @throws {RangeError} 尺寸非法或帧数据长度不匹配时抛出
 */
export function encodeGif(
    width: number,
    height: number,
    frames: readonly GifFrameInput[],
    options: GifEncodeOptions = {},
): Uint8Array {
    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
        throw new RangeError('gif-encoder: 尺寸非法')
    }
    if (frames.length === 0) {
        throw new RangeError('gif-encoder: 至少需要一帧')
    }
    const total = width * height * 4
    for (const frame of frames) {
        if (frame.data.length !== total) {
            throw new RangeError('gif-encoder: 帧数据长度与尺寸不一致')
        }
    }
    const transparent = options.transparent !== false
    const maxColors = Math.min(255, Math.max(2, options.maxColors ?? 255))
    const { samples, hasAlpha } = collectSamples(frames, transparent)
    const palette = quantize(samples, maxColors, { format: 'rgb565' })
    const useTransparent = transparent && hasAlpha
    const transparentIndex = useTransparent ? palette.length : 0
    if (useTransparent) {
        // 透明索引也要占一个调色板槽位，颜色本身不参与显示。
        palette.push([0, 0, 0])
    }
    const loop = options.loop ?? 0
    // 单帧或显式关闭时省略循环扩展，保持与原实现一致。
    const repeat = loop >= 0 && frames.length > 1 ? loop : -1
    const gif = GIFEncoder()
    frames.forEach((frame, frameIndex) => {
        const indices = applyPalette(frame.data, palette, 'rgb565')
        if (useTransparent) {
            for (let pixel = 0; pixel < width * height; pixel += 1) {
                if ((frame.data[pixel * 4 + 3] ?? 255) < 128) {
                    indices[pixel] = transparentIndex
                }
            }
        }
        gif.writeFrame(indices, width, height, {
            // 只在首帧写入全局调色板，后续帧复用。
            ...(frameIndex === 0 ? { palette } : {}),
            delay: Math.max(1, Math.round(frame.delayMs / 10)) * 10,
            repeat,
            transparent: useTransparent,
            transparentIndex,
            dispose: useTransparent ? 2 : 1,
        })
    })
    gif.finish()
    return gif.bytes()
}
