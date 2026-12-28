import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { probeVideoFile } from '../../../../../../src/main/data/media/video/index.ts'

/** 模拟 ffprobe 子进程：stdout 为事件流，kill 为可断言桩。 */
interface FakeChild extends EventEmitter {
    stdout: EventEmitter
    kill: (signal?: string) => void
}

/**
 * 创建假子进程与 kill 桩。
 *
 * @returns 子进程与 kill 桩
 */
function createFakeChild(): { child: FakeChild; kill: ReturnType<typeof vi.fn> } {
    const child = new EventEmitter() as FakeChild
    child.stdout = new EventEmitter()
    const kill = vi.fn()
    child.kill = kill
    return { child, kill }
}

describe('probeVideoFile', () => {
    it('收集输出并在正常退出后解析探测结果', async () => {
        const { child } = createFakeChild()
        const spawnMock = vi.fn(() => child)
        const pending = probeVideoFile('clip.mp4', 'ffprobe', {
            spawnImpl: spawnMock as unknown as typeof import('node:child_process').spawn,
            maxOutputBytes: 1024,
        })
        const payload = JSON.stringify({
            streams: [{ codec_type: 'video', codec_name: 'h264', width: 96, height: 64 }],
            format: { format_name: 'mov,mp4', duration: '1.0' },
        })
        child.stdout.emit('data', Buffer.from(payload))
        child.emit('close', 0)

        await expect(pending).resolves.toMatchObject({ width: 96, height: 64, durationMs: 1000 })
        expect(spawnMock).toHaveBeenCalledTimes(1)
        expect(spawnMock).toHaveBeenCalledWith(
            'ffprobe',
            expect.arrayContaining(['-hide_banner', '-show_streams']),
            expect.anything(),
        )
    })

    it('输出超过上限时终止子进程并失败', async () => {
        const { child, kill } = createFakeChild()
        const spawnMock = vi.fn(() => child)
        const pending = probeVideoFile('clip.mp4', 'ffprobe', {
            spawnImpl: spawnMock as unknown as typeof import('node:child_process').spawn,
            maxOutputBytes: 8,
        })
        child.stdout.emit('data', Buffer.from('123456789'))

        await expect(pending).rejects.toThrow('ffprobe 输出超过 8 字节上限')
        expect(kill).toHaveBeenCalledWith('SIGKILL')
    })

    it('并发探测最多同时运行 2 个 ffprobe，失败或完成后释放槽位', async () => {
        const children: ReturnType<typeof createFakeChild>[] = []
        const spawnMock = vi.fn(() => {
            const created = createFakeChild()
            children.push(created)
            return created.child
        })
        const spawnImpl = spawnMock as unknown as typeof import('node:child_process').spawn
        const payload = JSON.stringify({
            streams: [{ codec_type: 'video', codec_name: 'h264', width: 96, height: 64 }],
            format: { format_name: 'mov,mp4', duration: '1.0' },
        })

        const first = probeVideoFile('clip-1.mp4', 'ffprobe', { spawnImpl })
        const second = probeVideoFile('clip-2.mp4', 'ffprobe', { spawnImpl })
        const third = probeVideoFile('clip-3.mp4', 'ffprobe', { spawnImpl })
        expect(spawnMock).toHaveBeenCalledTimes(2)

        // 第一个探测失败也要归还槽位，第三个随即启动。
        children[0]?.child.emit('close', 1)
        await expect(first).rejects.toThrow(/退出码 1/)
        await new Promise<void>((resolve) => setImmediate(resolve))
        expect(spawnMock).toHaveBeenCalledTimes(3)

        children[1]?.child.stdout.emit('data', Buffer.from(payload))
        children[1]?.child.emit('close', 0)
        children[2]?.child.stdout.emit('data', Buffer.from(payload))
        children[2]?.child.emit('close', 0)
        await expect(second).resolves.toMatchObject({ width: 96, height: 64 })
        await expect(third).resolves.toMatchObject({ width: 96, height: 64 })
    })
})
