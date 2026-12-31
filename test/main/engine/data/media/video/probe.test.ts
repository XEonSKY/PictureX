import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { probeVideoFile } from '../../../../../../src/main/data/media/video/index.ts'

/** 模拟 ffmpeg 子进程：stderr 为事件流，kill 为可断言桩。 */
interface FakeChild extends EventEmitter {
    stderr: EventEmitter
    kill: (signal?: string) => void
}

/** 最小的 ffmpeg -i 输出（只含解析需要的行）。 */
const sampleOutput = [
    "Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'clip.mp4':",
    '  Duration: 00:00:01.00, start: 0.000000, bitrate: 10 kb/s',
    '  Stream #0:0[0x1](und): Video: h264 (High) (avc1 / 0x31637661), yuv420p(progressive), 96x64 [SAR 1:1 DAR 3:2], 25 fps',
].join('\n')

/**
 * 创建假子进程与 kill 桩。
 *
 * @returns 子进程与 kill 桩
 */
function createFakeChild(): { child: FakeChild; kill: ReturnType<typeof vi.fn> } {
    const child = new EventEmitter() as FakeChild
    child.stderr = new EventEmitter()
    const kill = vi.fn()
    child.kill = kill
    return { child, kill }
}

describe('probeVideoFile', () => {
    it('收集输出并在退出后解析探测结果', async () => {
        const { child } = createFakeChild()
        const spawnMock = vi.fn(() => child)
        const pending = probeVideoFile('clip.mp4', 'ffmpeg', {
            spawnImpl: spawnMock as unknown as typeof import('node:child_process').spawn,
            maxOutputBytes: 2048,
        })
        child.stderr.emit('data', Buffer.from(sampleOutput))
        // ffmpeg 只探测不输出目标文件时以非 0 退出，结果仍应被解析。
        child.emit('close', 1)

        await expect(pending).resolves.toMatchObject({ width: 96, height: 64, durationMs: 1000 })
        expect(spawnMock).toHaveBeenCalledTimes(1)
        expect(spawnMock).toHaveBeenCalledWith(
            'ffmpeg',
            expect.arrayContaining(['-hide_banner', '-nostdin', '-i', 'clip.mp4']),
            expect.anything(),
        )
    })

    it('输出超过上限时终止子进程并失败', async () => {
        const { child, kill } = createFakeChild()
        const spawnMock = vi.fn(() => child)
        const pending = probeVideoFile('clip.mp4', 'ffmpeg', {
            spawnImpl: spawnMock as unknown as typeof import('node:child_process').spawn,
            maxOutputBytes: 8,
        })
        child.stderr.emit('data', Buffer.from('123456789'))

        await expect(pending).rejects.toThrow('ffmpeg 输出超过 8 字节上限')
        expect(kill).toHaveBeenCalledWith('SIGKILL')
    })

    it('并发探测最多同时运行 2 个进程，失败或完成后释放槽位', async () => {
        const children: ReturnType<typeof createFakeChild>[] = []
        const spawnMock = vi.fn(() => {
            const created = createFakeChild()
            children.push(created)
            return created.child
        })
        const spawnImpl = spawnMock as unknown as typeof import('node:child_process').spawn

        const first = probeVideoFile('clip-1.mp4', 'ffmpeg', { spawnImpl })
        const second = probeVideoFile('clip-2.mp4', 'ffmpeg', { spawnImpl })
        const third = probeVideoFile('clip-3.mp4', 'ffmpeg', { spawnImpl })
        expect(spawnMock).toHaveBeenCalledTimes(2)

        // 第一个探测失败也要归还槽位，第三个随即启动。
        children[0]?.child.emit('close', 1)
        await expect(first).rejects.toThrow(/视频信息/)
        await new Promise<void>((resolve) => setImmediate(resolve))
        expect(spawnMock).toHaveBeenCalledTimes(3)

        children[1]?.child.stderr.emit('data', Buffer.from(sampleOutput))
        children[1]?.child.emit('close', 1)
        children[2]?.child.stderr.emit('data', Buffer.from(sampleOutput))
        children[2]?.child.emit('close', 1)
        await expect(second).resolves.toMatchObject({ width: 96, height: 64 })
        await expect(third).resolves.toMatchObject({ width: 96, height: 64 })
    })
})
