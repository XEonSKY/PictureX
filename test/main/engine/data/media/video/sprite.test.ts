import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { afterEach, describe, expect, it } from 'vitest'
import {
    getVideoSprite,
    videoSpriteCachePath,
} from '../../../../../../src/main/engine/data/media/video/index.ts'

let workDir: string | undefined

afterEach(() => {
    if (workDir) {
        rmSync(workDir, { recursive: true, force: true })
        workDir = undefined
    }
})

/**
 * 创建临时目录与一张合成帧图片，供注入的抽帧替身复用。
 *
 * @returns 数据目录、源视频路径与帧图片路径
 */
async function setup(): Promise<{ dataDir: string; sourcePath: string; framePath: string }> {
    workDir = mkdtempSync(join(tmpdir(), 'picturex-sprite-'))
    const dataDir = workDir
    const sourcePath = join(workDir, 'clip.mkv')
    writeFileSync(sourcePath, 'fake-video')
    const frameDir = join(workDir, 'frames')
    mkdirSync(frameDir, { recursive: true })
    const framePath = join(frameDir, 'frame.jpg')
    await sharp({
        create: { width: 160, height: 90, channels: 3, background: { r: 40, g: 120, b: 200 } },
    })
        .jpeg()
        .toFile(framePath)
    return { dataDir, sourcePath, framePath }
}

describe('视频时间轴雪碧图', () => {
    it('均匀抽 24 帧拼成 6×4 雪碧图，二次请求命中缓存不再抽帧', async () => {
        const { dataDir, sourcePath, framePath } = await setup()
        const times: number[] = []
        const renderFrame = (async (request: { timeMs: number }) => {
            times.push(request.timeMs)
            return framePath
        }) as never
        const result = await getVideoSprite({
            dataDir,
            sourcePath,
            sha256: 'deadbeef',
            durationMs: 24_000,
            renderFrame,
        })
        expect(result).toMatchObject({
            frameWidth: 160,
            frameHeight: 90,
            columns: 6,
            rows: 4,
            frameCount: 24,
            intervalMs: 1000,
            durationMs: 24_000,
        })
        expect(result.path).toBe(videoSpriteCachePath(dataDir, 'deadbeef', 160, 24))
        expect(existsSync(result.path)).toBe(true)
        const meta = await sharp(result.path).metadata()
        expect(meta.width).toBe(960)
        expect(meta.height).toBe(360)
        expect(times).toHaveLength(24)
        expect(times.every((time) => time >= 0 && time < 24_000)).toBe(true)
        expect([...times].sort((left, right) => left - right)).toEqual(times)

        let extraCalls = 0
        const cached = await getVideoSprite({
            dataDir,
            sourcePath,
            sha256: 'deadbeef',
            durationMs: 24_000,
            renderFrame: (async () => {
                extraCalls += 1
                return framePath
            }) as never,
        })
        expect(cached.path).toBe(result.path)
        expect(extraCalls).toBe(0)
    })

    it('支持自定义帧数与列数，行数向上取整', async () => {
        const { dataDir, sourcePath, framePath } = await setup()
        const result = await getVideoSprite({
            dataDir,
            sourcePath,
            sha256: 'abc',
            durationMs: 5000,
            frameCount: 5,
            columns: 2,
            renderFrame: (async () => framePath) as never,
        })
        expect(result).toMatchObject({ columns: 2, rows: 3, frameCount: 5, intervalMs: 1000 })
        const meta = await sharp(result.path).metadata()
        expect(meta.width).toBe(320)
        expect(meta.height).toBe(270)
    })

    it('抽帧失败返回 UNAVAILABLE，不留下半成品缓存', async () => {
        const { dataDir, sourcePath } = await setup()
        await expect(
            getVideoSprite({
                dataDir,
                sourcePath,
                sha256: 'fail',
                durationMs: 5000,
                frameCount: 4,
                renderFrame: (async () => {
                    throw new Error('抽帧失败：坏帧')
                }) as never,
            }),
        ).rejects.toMatchObject({ code: 'UNAVAILABLE' })
        expect(existsSync(join(dataDir, 'cache', 'video-sprite', 'fail-160-4.jpg'))).toBe(false)
    })

    it('源文件不存在返回 NOT_FOUND', async () => {
        const { dataDir } = await setup()
        await expect(
            getVideoSprite({
                dataDir,
                sourcePath: join(dataDir, 'missing.mkv'),
                sha256: 'x',
                durationMs: 1000,
            }),
        ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    })
})
