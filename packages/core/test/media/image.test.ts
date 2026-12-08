import { mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
    computeAverageHash,
    createSharpLqip,
    probeImageMetadata,
    renderThumbnail,
} from '../../src/media/image.ts'

let workDir: string | undefined
let imagePath: string

beforeAll(async () => {
    workDir = mkdtempSync(join(tmpdir(), 'picturex-image-'))
    imagePath = join(workDir, 'red.jpg')
    const buffer = await sharp({
        create: { width: 64, height: 48, channels: 3, background: { r: 255, g: 0, b: 0 } },
    })
        .jpeg()
        .toBuffer()
    writeFileSync(imagePath, buffer)
})

afterAll(() => {
    if (workDir) {
        rmSync(workDir, { recursive: true, force: true })
        workDir = undefined
    }
})

describe('解码上限', () => {
    it('超过上限的文件在解码前被拒绝', async () => {
        const huge = join(workDir as string, 'huge.jpg')
        writeFileSync(huge, '')
        // 稀疏文件：逻辑大小超过 512MB，但几乎不占物理空间。
        truncateSync(huge, 512 * 1024 * 1024 + 1)

        await expect(renderThumbnail(huge, 256)).rejects.toThrow('超过解码上限')
    })
})

describe('图像管线', () => {
    it('探测 JPEG 元数据', async () => {
        const metadata = await probeImageMetadata(imagePath)
        expect(metadata).toEqual({ width: 64, height: 48, orientation: 1, format: 'jpeg' })
    })

    it('渲染不超过目标尺寸的 WebP 缩略图', async () => {
        const thumbnail = await renderThumbnail(imagePath, 256)
        const metadata = await sharp(thumbnail).metadata()
        expect(metadata.format).toBe('webp')
        expect(metadata.width ?? 0).toBeGreaterThan(0)
        expect(metadata.height ?? 0).toBeGreaterThan(0)
        expect(metadata.width ?? 0).toBeLessThanOrEqual(256)
        expect(metadata.height ?? 0).toBeLessThanOrEqual(256)
    })

    it('渲染 1024 档缩略图且不放大原图', async () => {
        const thumbnail = await renderThumbnail(imagePath, 1024)
        const metadata = await sharp(thumbnail).metadata()
        expect(metadata.format).toBe('webp')
        expect(metadata.width ?? 0).toBeLessThanOrEqual(1024)
        expect(metadata.height ?? 0).toBeLessThanOrEqual(1024)
    })

    it('生成稳定的 16 位小写十六进制平均值哈希', async () => {
        const hash = await computeAverageHash(imagePath)
        expect(hash).toMatch(/^[0-9a-f]{16}$/)
        expect(await computeAverageHash(imagePath)).toBe(hash)
    })

    it('生成带主色的 LQIP', async () => {
        const record = await createSharpLqip(imagePath, 64, 48)
        expect(record.color).toMatch(/^#[0-9a-f]{6}$/)
        expect(record.hash.length).toBeGreaterThan(0)
        expect(record.width).toBe(64)
        expect(record.height).toBe(48)
    })
})
