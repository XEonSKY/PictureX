/**
 * 视频预览帧抽帧：缓存、并发去重、失败兜底与真实 ffmpeg 各一条。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveFfmpegPath } from '../../../../../../src/main/engine/data/media/ffmpeg.ts'
import {
    bucketFrameTime,
    renderVideoFrame,
    videoFrameCachePath,
} from '../../../../../../src/main/engine/data/media/video/frame.ts'

let dataDir: string | undefined
let sourcePath: string | undefined

/**
 * 探测本机 ffmpeg 是否可执行。
 *
 * @returns 可执行时返回 true
 */
function ffmpegAvailable(): boolean {
    try {
        return (
            spawnSync(resolveFfmpegPath(), ['-version'], { windowsHide: true, stdio: 'ignore' })
                .status === 0
        )
    } catch {
        return false
    }
}

/** 本机是否有可用的 ffmpeg；没有时跳过真实抽取用例。 */
const hasFfmpeg = ffmpegAvailable()

/**
 * 创建临时视频文件占位（内容随意，仅用于存在性检查）。
 *
 * @returns 数据目录与源文件路径
 */
function createFixture(): { dataDir: string; sourcePath: string } {
    dataDir = mkdtempSync(join(tmpdir(), 'picturex-frame-'))
    sourcePath = join(dataDir, 'clip.mp4')
    writeFileSync(sourcePath, 'fake-video')
    return { dataDir, sourcePath }
}

afterEach(() => {
    if (dataDir) {
        rmSync(dataDir, { recursive: true, force: true })
    }
    dataDir = undefined
    sourcePath = undefined
})

describe('视频预览帧', () => {
    it('时间点按 500ms 归档', () => {
        expect(bucketFrameTime(0)).toBe(0)
        expect(bucketFrameTime(260)).toBe(500)
        expect(bucketFrameTime(1240)).toBe(1000)
        expect(bucketFrameTime(-5)).toBe(0)
    })

    it('命中缓存时不调用 ffmpeg', async () => {
        const fixture = createFixture()
        const target = videoFrameCachePath(fixture.dataDir, 'abc123', 320, 1500)
        mkdirSync(join(fixture.dataDir, 'cache', 'video-frame'), { recursive: true })
        writeFileSync(target, 'cached')
        let calls = 0
        const run = async (): Promise<void> => {
            calls += 1
        }
        const result = await renderVideoFrame({
            dataDir: fixture.dataDir,
            sourcePath: fixture.sourcePath,
            sha256: 'abc123',
            durationMs: 5000,
            timeMs: 1400,
            width: 320,
            runFfmpeg: run,
        })
        expect(result).toBe(target)
        expect(calls).toBe(0)
        expect(readFileSync(result, 'utf8')).toBe('cached')
    })

    it('同一档位的并发请求只跑一次 ffmpeg', async () => {
        const fixture = createFixture()
        let calls = 0
        const run = async (args: readonly string[]): Promise<void> => {
            calls += 1
            await new Promise((resolve) => setTimeout(resolve, 10))
            const output = args[args.length - 1]
            if (typeof output === 'string') {
                writeFileSync(output, 'frame')
            }
        }
        const base = {
            dataDir: fixture.dataDir,
            sourcePath: fixture.sourcePath,
            sha256: 'abc123',
            durationMs: 5000,
            width: 320,
            runFfmpeg: run,
        }
        const results = await Promise.all([
            renderVideoFrame({ ...base, timeMs: 1000 }),
            renderVideoFrame({ ...base, timeMs: 1200 }),
            renderVideoFrame({ ...base, timeMs: 1100 }),
        ])
        expect(new Set(results).size).toBe(1)
        expect(calls).toBe(1)
    })

    it('两次尝试都失败时抛出 UNAVAILABLE', async () => {
        const fixture = createFixture()
        let calls = 0
        const run = async (): Promise<void> => {
            calls += 1
            throw new Error('ffmpeg 退出码 1')
        }
        await expect(
            renderVideoFrame({
                dataDir: fixture.dataDir,
                sourcePath: fixture.sourcePath,
                sha256: 'abc123',
                durationMs: 5000,
                timeMs: 0,
                width: 320,
                runFfmpeg: run,
            }),
        ).rejects.toMatchObject({ code: 'UNAVAILABLE' })
        expect(calls).toBe(2)
    })

    it('源文件不存在时抛出 NOT_FOUND', async () => {
        const fixture = createFixture()
        rmSync(fixture.sourcePath, { force: true })
        await expect(
            renderVideoFrame({
                dataDir: fixture.dataDir,
                sourcePath: fixture.sourcePath,
                sha256: null,
                durationMs: 0,
                timeMs: 0,
                width: 320,
            }),
        ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    })

    it.skipIf(!hasFfmpeg)(
        '用真实 ffmpeg 从生成的短视频抽帧',
        async () => {
            const ffmpegPath = resolveFfmpegPath()
            const fixture = createFixture()
            const created = spawnSync(
                ffmpegPath,
                [
                    '-hide_banner',
                    '-nostdin',
                    '-y',
                    '-f',
                    'lavfi',
                    '-i',
                    'testsrc=size=96x64:rate=10:duration=1',
                    '-pix_fmt',
                    'yuv420p',
                    fixture.sourcePath,
                ],
                { windowsHide: true, stdio: 'ignore' },
            )
            expect(created.status).toBe(0)
            const frame = await renderVideoFrame({
                dataDir: fixture.dataDir,
                sourcePath: fixture.sourcePath,
                sha256: null,
                durationMs: 1000,
                timeMs: 500,
                width: 160,
                ffmpegPath,
            })
            expect(existsSync(frame)).toBe(true)
            const bytes = readFileSync(frame)
            expect(bytes.length).toBeGreaterThan(1000)
            expect(bytes[0]).toBe(0xff)
            expect(bytes[1]).toBe(0xd8)
        },
        30_000,
    )
})
