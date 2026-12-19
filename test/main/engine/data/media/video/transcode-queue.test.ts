import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
    VideoTranscodeQueue,
    type VideoTranscodeRequest,
} from '../../../../../../src/main/engine/data/media/video/index.ts'

/** 模拟 ffmpeg 子进程：stdout/stderr 是真实流，close 事件由测试手动触发。 */
class FakeChild extends EventEmitter {
    readonly stdout = new PassThrough()
    readonly stderr = new PassThrough()
    exitCode: number | null = null
    readonly kill = vi.fn(() => {
        if (this.exitCode === null) {
            this.exitCode = 137
            queueMicrotask(() => {
                this.emit('close', 137)
            })
        }
        return true
    })

    /**
     * 以指定退出码结束进程。
     *
     * @param code 退出码
     * @returns 无
     */
    finish(code: number): void {
        if (this.exitCode !== null) {
            return
        }
        this.exitCode = code
        queueMicrotask(() => {
            this.emit('close', code)
        })
    }
}

let workDir: string | undefined

afterEach(() => {
    if (workDir) {
        rmSync(workDir, { recursive: true, force: true })
        workDir = undefined
    }
})

/**
 * 创建可控的转码队列与子进程记录。
 *
 * @returns 队列、子进程列表、启动参数与控制时钟
 */
function setupQueue(): {
    queue: VideoTranscodeQueue
    children: FakeChild[]
    spawnedArgs: string[][]
    clock: { now: number }
    request: (key: string, priority?: VideoTranscodeRequest['priority']) => VideoTranscodeRequest
} {
    workDir = mkdtempSync(join(tmpdir(), 'picturex-transcode-'))
    const children: FakeChild[] = []
    const spawnedArgs: string[][] = []
    const clock = { now: 1000 }
    const spawnProcess = ((_command: string, args: readonly string[]) => {
        const child = new FakeChild()
        children.push(child)
        spawnedArgs.push([...args])
        writeFileSync(args[args.length - 1] as string, 'fake-output')
        return child
    }) as never
    const queue = new VideoTranscodeQueue({
        ffmpegPath: 'ffmpeg',
        maxConcurrent: 1,
        spawnProcess,
        now: () => clock.now,
    })
    const request = (
        key: string,
        priority?: VideoTranscodeRequest['priority'],
    ): VideoTranscodeRequest => ({
        cacheKey: key,
        sourcePath: join(workDir as string, key + '.mkv'),
        outputPath: join(workDir as string, key + '.mp4'),
        durationMs: 10_000,
        hasAudio: false,
        priority,
    })
    return { queue, children, spawnedArgs, clock, request }
}

/**
 * 等待微任务与 close 事件派发完毕。
 *
 * @returns 无
 */
async function tick(): Promise<void> {
    await new Promise<void>((resolve) => {
        setImmediate(resolve)
    })
}

describe('VideoTranscodeQueue 优先级 / 取消 / ETA', () => {
    it('同并发下按 high → normal → low 与入队先后调度，完成的任务落盘', async () => {
        const { queue, children, request } = setupQueue()
        queue.prepare(request('a-low', 'low'))
        expect(queue.prepare(request('b-low', 'low'))).toMatchObject({
            status: 'queued',
            queuePosition: 1,
        })
        queue.prepare(request('c-normal', 'normal'))
        expect(queue.prepare(request('d-high', 'high'))).toMatchObject({
            status: 'queued',
            queuePosition: 1,
        })
        expect(queue.prepare(request('b-low', 'low')).queuePosition).toBe(3)
        expect(children).toHaveLength(1)

        children[0]?.finish(0)
        await tick()
        expect(existsSync(join(workDir as string, 'a-low.mp4'))).toBe(true)
        // 第二个启动的是 high 的 d，而不是先入队的 b。
        expect(children).toHaveLength(2)
        expect(children[1]?.stdout).toBeDefined()

        children[1]?.finish(0)
        await tick()
        expect(children).toHaveLength(3)
        children[2]?.finish(0)
        await tick()
        expect(children).toHaveLength(4)
        expect(existsSync(join(workDir as string, 'd-high.mp4'))).toBe(true)
    })

    it('同键排队请求以更高优先级再次 prepare 时提升排队位置', () => {
        const { queue, request } = setupQueue()
        queue.prepare(request('running', 'normal'))
        expect(queue.prepare(request('b', 'low')).queuePosition).toBe(1)
        queue.prepare(request('c', 'normal'))
        expect(queue.prepare(request('b', 'high')).queuePosition).toBe(1)
    })

    it('取消排队任务：返回 true 且不再被调度，可重新入队重试', async () => {
        const { queue, children, request } = setupQueue()
        queue.prepare(request('running', 'normal'))
        queue.prepare(request('cancelled', 'normal'))
        queue.prepare(request('next', 'normal'))
        expect(queue.cancel('cancelled')).toBe(true)
        expect(queue.cancel('cancelled')).toBe(false)
        expect(queue.cancel('missing')).toBe(false)
        children[0]?.finish(0)
        await tick()
        // 被取消的任务没有启动，直接调度下一个。
        expect(children).toHaveLength(2)
        expect(existsSync(join(workDir as string, 'cancelled.mp4'))).toBe(false)
        expect(queue.prepare(request('cancelled', 'normal')).status).toBe('queued')
    })

    it('取消运行中任务：终止子进程、清理半成品并继续调度后续任务', async () => {
        const { queue, children, request } = setupQueue()
        queue.prepare(request('running', 'normal'))
        queue.prepare(request('next', 'normal'))
        expect(queue.cancel('running')).toBe(true)
        expect(children[0]?.kill).toHaveBeenCalled()
        await tick()
        expect(existsSync(join(workDir as string, 'running.mp4'))).toBe(false)
        expect(existsSync(join(workDir as string, 'running.mp4.part'))).toBe(false)
        expect(queue.cancel('running')).toBe(false)
        expect(children).toHaveLength(2)
    })

    it('运行中按已用时间与进度给出 ETA，进度过小时为 null；排队任务给出位置', () => {
        const { queue, children, clock, request } = setupQueue()
        const first = queue.prepare(request('running', 'normal'))
        expect(first).toMatchObject({ status: 'running', etaMs: null, queuePosition: 0 })
        children[0]?.stdout.write('out_time_us=2500000\n')
        clock.now = 1200
        expect(queue.prepare(request('running', 'normal')).etaMs).toBeNull()
        clock.now = 3000
        const running = queue.prepare(request('running', 'normal'))
        // elapsed=2000ms，已处理 2500ms / 总 10000ms → 剩余 2000×7500/2500=6000ms。
        expect(running).toMatchObject({ status: 'running', progress: 0.25, etaMs: 6000 })
        const queued = queue.prepare(request('waiting', 'normal'))
        expect(queued).toMatchObject({ status: 'queued', queuePosition: 1, etaMs: null })
    })

    it('取消后的任务再次 prepare 会重新入队，而不是返回取消状态', async () => {
        const { queue, children, request } = setupQueue()
        queue.prepare(request('a', 'normal'))
        queue.cancel('a')
        await tick()
        const again = queue.prepare(request('a', 'normal'))
        expect(again.status).toBe('running')
        expect(children).toHaveLength(2)
    })
})
