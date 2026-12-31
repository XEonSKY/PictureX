import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { analyzeAssetFile } from '../../../../../src/main/data/media/analyze.ts'
import {
    computeThumbnailAverageHash,
    renderMediumThumbnail,
} from '../../../../../src/main/data/media/analyze-decode.ts'

const gradientWidth = 800
const gradientHeight = 800

let workDir: string | undefined
let risingPath: string
let fallingPath: string

/**
 * 生成水平渐变 JPEG，用于区分亮暗分布。
 *
 * @param path 输出路径
 * @param rising 是否从左到右变亮
 * @returns 无
 */
async function writeGradientJpeg(path: string, rising: boolean): Promise<void> {
    const raw = Buffer.alloc(gradientWidth * gradientHeight * 3)
    for (let y = 0; y < gradientHeight; y += 1) {
        for (let x = 0; x < gradientWidth; x += 1) {
            const value = rising ? x * 2 : (gradientWidth - 1 - x) * 2
            const offset = (y * gradientWidth + x) * 3
            raw[offset] = value
            raw[offset + 1] = value
            raw[offset + 2] = value
        }
    }
    const buffer = await sharp(raw, {
        raw: { width: gradientWidth, height: gradientHeight, channels: 3 },
    })
        .jpeg({ quality: 95 })
        .toBuffer()
    writeFileSync(path, buffer)
}

beforeAll(async () => {
    workDir = mkdtempSync(join(tmpdir(), 'picturex-analyze-decode-'))
    risingPath = join(workDir, 'rising.jpg')
    fallingPath = join(workDir, 'falling.jpg')
    await writeGradientJpeg(risingPath, true)
    await writeGradientJpeg(fallingPath, false)
})

afterAll(() => {
    if (workDir) {
        rmSync(workDir, { recursive: true, force: true })
        workDir = undefined
    }
})

describe('analyzeAssetFile 单次解码派生', () => {
    it('一次解码得到 540 中图、1200 大图与 phash', async () => {
        const result = await analyzeAssetFile({ path: risingPath, kind: 'image' })

        expect(result.thumbMedium).not.toBeNull()
        expect(result.thumbLarge).not.toBeNull()
        expect(result.phash).not.toBeNull()
        if (!result.thumbMedium || !result.thumbLarge || !result.phash) {
            throw new Error('分析结果缺少派生数据')
        }

        const medium = await sharp(Buffer.from(result.thumbMedium)).metadata()
        expect(medium.format).toBe('webp')
        expect(medium.width ?? 0).toBeLessThanOrEqual(540)
        expect(medium.height ?? 0).toBeLessThanOrEqual(540)
        expect(medium.width).toBe(540)

        const large = await sharp(Buffer.from(result.thumbLarge)).metadata()
        expect(large.format).toBe('webp')
        expect(large.width ?? 0).toBeLessThanOrEqual(1200)
        expect(large.height ?? 0).toBeLessThanOrEqual(1200)
        expect(large.width).toBe(800)

        expect(result.phash).toMatch(/^[0-9a-f]{16}$/)
        expect(result.width).toBe(gradientWidth)
        expect(result.height).toBe(gradientHeight)
        expect(result.orientation).toBe(1)
    })

    it('同一张图的 phash 稳定，且能区分亮暗分布相反的图', async () => {
        const first = await analyzeAssetFile({ path: risingPath, kind: 'image' })
        const second = await analyzeAssetFile({ path: risingPath, kind: 'image' })
        const reversed = await analyzeAssetFile({ path: fallingPath, kind: 'image' })

        expect(second.phash).toBe(first.phash)
        expect(reversed.phash).not.toBe(first.phash)
    })

    it('复用已有 1200 档字节派生中图与 pHash，不再要求原图可读', async () => {
        const first = await analyzeAssetFile({ path: risingPath, kind: 'image' })
        if (!first.thumbLarge) {
            throw new Error('缺少大档缩略图')
        }
        const missing = join(workDir ?? tmpdir(), 'missing.jpg')
        const result = await analyzeAssetFile({
            path: missing,
            kind: 'image',
            width: gradientWidth,
            height: gradientHeight,
            existingLarge: first.thumbLarge,
        })

        expect(result.thumbLarge).toEqual(first.thumbLarge)
        expect(result.thumbMedium).not.toBeNull()
        expect(result.phash).toBe(first.phash)
        expect(result.width).toBe(gradientWidth)
        expect(result.height).toBe(gradientHeight)
    })

    it('缩略图派生失败时只丢该步骤结果', async () => {
        const missing = join(workDir ?? tmpdir(), 'missing.jpg')
        const result = await analyzeAssetFile({
            path: missing,
            kind: 'image',
            width: 10,
            height: 20,
        })

        expect(result).toMatchObject({
            thumbMedium: null,
            thumbLarge: null,
            phash: null,
            width: 10,
            height: 20,
        })
    })
})

describe('缩略图派生工具', () => {
    it('从 1200 档字节派生 540 中图', async () => {
        const base = await sharp(risingPath).resize(1200, 1200, { fit: 'inside' }).jpeg().toBuffer()
        const medium = await renderMediumThumbnail(base, 75)
        const metadata = await sharp(medium).metadata()

        expect(metadata.format).toBe('webp')
        expect(metadata.width ?? 0).toBeLessThanOrEqual(540)
        expect(metadata.height ?? 0).toBeLessThanOrEqual(540)
    })

    it('同一大档字节的哈希稳定且为 16 位十六进制', async () => {
        const base = await sharp(risingPath).resize(1200, 1200, { fit: 'inside' }).jpeg().toBuffer()

        expect(await computeThumbnailAverageHash(base)).toBe(
            await computeThumbnailAverageHash(base),
        )
        expect(await computeThumbnailAverageHash(base)).toMatch(/^[0-9a-f]{16}$/)
    })
})
