import { describe, expect, it } from 'vitest'
import { encodeGif } from '../../../src/renderer/util/gif-encoder.ts'

/** 解码得到的一帧。 */
interface DecodedFrame {
    /** 调色板索引 */
    indices: Uint8Array
    /** 延时（1/100 秒） */
    delay: number
    /** 透明色索引 */
    transparent: number | null
    /** 处置方式 */
    disposal: number
}

/** 解码结果。 */
interface DecodedGif {
    /** 逻辑画布宽 */
    width: number
    /** 逻辑画布高 */
    height: number
    /** 全局调色板 */
    palette: number[][]
    /** 帧列表 */
    frames: DecodedFrame[]
    /** 循环次数 */
    loop: number | null
}

/**
 * LZW 解码，按 GIF 规范的码长增长时机实现。
 *
 * @param data 压缩数据
 * @param minCodeSize 最小码长
 * @returns 索引序列
 */
function lzwDecode(data: Uint8Array, minCodeSize: number): Uint8Array {
    const clearCode = 1 << minCodeSize
    const endCode = clearCode + 1
    let codeSize = minCodeSize + 1
    let bit = 0
    let table: number[][] = []
    const reset = (): void => {
        table = []
        for (let index = 0; index < clearCode; index += 1) {
            table.push([index])
        }
        table.push([])
        table.push([])
    }
    reset()
    const output: number[] = []
    let previous: number[] | null = null
    const read = (): number => {
        let value = 0
        for (let offset = 0; offset < codeSize; offset += 1) {
            const byte = data[bit >> 3] ?? 0
            value |= ((byte >> (bit & 7)) & 1) << offset
            bit += 1
        }
        return value
    }
    while (bit >> 3 < data.length) {
        const code = read()
        if (code === clearCode) {
            reset()
            codeSize = minCodeSize + 1
            previous = null
            continue
        }
        if (code === endCode) {
            break
        }
        let entry: number[]
        if (code < table.length) {
            entry = table[code] ?? []
        } else if (previous) {
            entry = [...previous, previous[0] ?? 0]
        } else {
            throw new Error('bad gif stream')
        }
        output.push(...entry)
        if (previous) {
            table.push([...previous, entry[0] ?? 0])
            if (table.length === 1 << codeSize && codeSize < 12) {
                codeSize += 1
            }
        }
        previous = entry
    }
    return Uint8Array.from(output)
}

/**
 * 解析 GIF，只覆盖编码器会用到的结构，用于校验输出。
 *
 * @param bytes GIF 字节
 * @returns 解码结果
 */
function decodeGif(bytes: Uint8Array): DecodedGif {
    let pointer = 0
    const ascii = (length: number): string => {
        let text = ''
        for (let index = 0; index < length; index += 1) {
            text += String.fromCharCode(bytes[pointer + index] ?? 0)
        }
        pointer += length
        return text
    }
    const byte = (): number => bytes[pointer++] ?? 0
    const short = (): number => {
        const value = (bytes[pointer] ?? 0) | ((bytes[pointer + 1] ?? 0) << 8)
        pointer += 2
        return value
    }
    expect(ascii(6)).toBe('GIF89a')
    const width = short()
    const height = short()
    const packed = byte()
    byte()
    byte()
    const palette: number[][] = []
    if (packed & 0x80) {
        const size = 1 << ((packed & 0x07) + 1)
        for (let index = 0; index < size; index += 1) {
            palette.push([byte(), byte(), byte()])
        }
    }
    const frames: DecodedFrame[] = []
    let loop: number | null = null
    let pending: { delay: number; transparent: number | null; disposal: number } | null = null
    for (;;) {
        const tag = byte()
        if (tag === 0x3b || pointer >= bytes.length) {
            break
        }
        if (tag === 0x21) {
            const label = byte()
            if (label === 0xf9) {
                const size = byte()
                const flags = byte()
                const delay = short()
                const index = byte()
                pointer += 1
                expect(size).toBe(4)
                pending = {
                    delay,
                    transparent: flags & 1 ? index : null,
                    disposal: (flags >> 2) & 0x07,
                }
            } else if (label === 0xff) {
                const size = byte()
                const identifier = ascii(size)
                const subSize = byte()
                if (identifier === 'NETSCAPE2.0') {
                    loop = (bytes[pointer + 1] ?? 0) | ((bytes[pointer + 2] ?? 0) << 8)
                }
                pointer += subSize
                pointer += 1
            } else {
                for (;;) {
                    const size = byte()
                    if (size === 0) {
                        break
                    }
                    pointer += size
                }
            }
            continue
        }
        if (tag !== 0x2c) {
            throw new Error(`unexpected block ${String(tag)}`)
        }
        pointer += 8
        const imagePacked = byte()
        if (imagePacked & 0x80) {
            pointer += (1 << ((imagePacked & 0x07) + 1)) * 3
        }
        const minCodeSize = byte()
        const chunks: number[] = []
        for (;;) {
            const size = byte()
            if (size === 0) {
                break
            }
            for (let index = 0; index < size; index += 1) {
                chunks.push(byte())
            }
        }
        frames.push({
            indices: lzwDecode(Uint8Array.from(chunks), minCodeSize),
            delay: pending?.delay ?? 0,
            transparent: pending?.transparent ?? null,
            disposal: pending?.disposal ?? 0,
        })
        pending = null
    }
    return { width, height, palette, frames, loop }
}

/**
 * 生成纯色 RGBA 帧。
 *
 * @param colors 按行优先排列的颜色
 * @returns RGBA 数据
 */
function rgba(colors: readonly [number, number, number, number][]): Uint8ClampedArray {
    const data = new Uint8ClampedArray(colors.length * 4)
    colors.forEach((color, index) => {
        data[index * 4] = color[0]
        data[index * 4 + 1] = color[1]
        data[index * 4 + 2] = color[2]
        data[index * 4 + 3] = color[3]
    })
    return data
}

describe('GIF 编码器', () => {
    it('四色小图逐像素还原', () => {
        const frame = rgba([
            [255, 0, 0, 255],
            [0, 255, 0, 255],
            [0, 0, 255, 255],
            [255, 255, 255, 255],
        ])
        const bytes = encodeGif(2, 2, [{ data: frame, delayMs: 120 }])
        const decoded = decodeGif(bytes)
        expect(decoded.width).toBe(2)
        expect(decoded.height).toBe(2)
        expect(decoded.frames).toHaveLength(1)
        const indices = decoded.frames[0]?.indices ?? new Uint8Array()
        expect(indices).toHaveLength(4)
        const colors = [...indices].map((index) => decoded.palette[index])
        expect(colors).toEqual([
            [255, 0, 0],
            [0, 255, 0],
            [0, 0, 255],
            [255, 255, 255],
        ])
        expect(decoded.frames[0]?.delay).toBe(12)
    })

    it('动图写入循环扩展与每帧延时', () => {
        const red = rgba([
            [255, 0, 0, 255],
            [255, 0, 0, 255],
        ])
        const blue = rgba([
            [0, 0, 255, 255],
            [0, 0, 255, 255],
        ])
        const bytes = encodeGif(2, 1, [
            { data: red, delayMs: 80 },
            { data: blue, delayMs: 250 },
        ])
        const decoded = decodeGif(bytes)
        expect(decoded.loop).toBe(0)
        expect(decoded.frames).toHaveLength(2)
        expect(decoded.frames.map((frame) => frame.delay)).toEqual([8, 25])
    })

    it('透明像素映射到透明索引并使用恢复背景处置', () => {
        const frame = rgba([
            [10, 20, 30, 255],
            [10, 20, 30, 0],
        ])
        const bytes = encodeGif(2, 1, [{ data: frame, delayMs: 100 }])
        const decoded = decodeGif(bytes)
        const current = decoded.frames[0]
        expect(current?.transparent).not.toBeNull()
        expect(current?.disposal).toBe(2)
        const indices = current?.indices ?? new Uint8Array()
        expect(indices[0]).not.toBe(current?.transparent)
        expect(indices[1]).toBe(current?.transparent)
    })

    it('颜色数超过调色板时量化到 256 以内', () => {
        const colors: [number, number, number, number][] = []
        for (let index = 0; index < 900; index += 1) {
            colors.push([index % 256, (index * 7) % 256, (index * 13) % 256, 255])
        }
        const bytes = encodeGif(30, 30, [{ data: rgba(colors), delayMs: 40 }])
        const decoded = decodeGif(bytes)
        expect(decoded.palette.length).toBeLessThanOrEqual(256)
        expect(decoded.frames[0]?.indices.length).toBe(900)
    })

    it('尺寸或帧数据非法时抛错', () => {
        expect(() => encodeGif(0, 10, [])).toThrow(RangeError)
        expect(() => encodeGif(2, 2, [{ data: new Uint8ClampedArray(4), delayMs: 10 }])).toThrow(
            RangeError,
        )
    })
})
