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
})
