import { describe, expect, it } from 'vitest'
import { MainComputeHost, type ComputeHostChild } from '../../../src/main/compute/host'
import type { ComputeTask } from '../../../src/main/data/jobs/compute-pool'

/** 测试用计算任务：载荷里的 value 原样作为结果返回。 */
function taskOf(value: string): ComputeTask {
    return { kind: 'analyze', payload: { value } }
}

/** 可观察的假 utilityProcess 子进程。 */
class FakeChild implements ComputeHostChild {
    /** 是否在收到任务后自动回包 */
    autoReply = true
    /** 按载荷决定是否自动回包（用于模拟崩溃任务） */
    reply?: (payload: Record<string, unknown> | undefined) => boolean
    /** 调用 kill 的次数 */
    kills = 0
    /** 已投递的任务载荷 */
    readonly received: unknown[] = []
    pid: number | undefined = 100
    private readonly messageListeners: ((message: unknown) => void)[] = []
    private readonly exitListeners: ((code: number) => void)[] = []

    on(event: 'message' | 'exit', listener: (value: never) => void): void {
        if (event === 'message') {
            this.messageListeners.push(listener as (message: unknown) => void)
        } else {
            this.exitListeners.push(listener as (code: number) => void)
        }
    }

    postMessage(message: unknown): void {
        this.received.push(message)
        const task = (message as { task?: ComputeTask }).task
        const payload = task?.payload
        if (!this.autoReply || this.reply?.(payload) === false) {
            return
        }
        queueMicrotask(() => {
            this.emitMessage({ ok: true, result: payload?.['value'] })
        })
    }

    kill(): boolean {
        this.kills += 1
        this.pid = undefined
        queueMicrotask(() => {
            this.emitExit(0)
        })
        return true
    }

    /** 模拟 worker 回传结果。 */
    emitMessage(message: unknown): void {
        for (const listener of this.messageListeners) {
            listener(message)
        }
    }

    /** 模拟 worker 退出。 */
    emitExit(code: number): void {
        for (const listener of this.exitListeners) {
            listener(code)
        }
    }
}

/** 创建注入假子进程的计算宿主。 */
function createHost(
    options: {
        resolve?: boolean
        reply?: (payload: Record<string, unknown> | undefined) => boolean
    } = {},
) {
    const children: FakeChild[] = []
    const host = new MainComputeHost({
        post: () => undefined,
        resolveWorker: () => (options.resolve === false ? null : 'fake-worker.js'),
        spawnWorker: () => {
            const child = new FakeChild()
            child.reply = options.reply
            children.push(child)
            return child
        },
    })
    return { host, children }
}

describe('MainComputeHost 计算池', () => {
    it('连续提交超过并发上限的任务全部完成并复用槽位', async () => {
        const { host, children } = createHost()
        const pool = host.createPool('analyze')
        expect(pool.concurrency).toBe(2)
        const results = await Promise.all(
            Array.from({ length: 7 }, (_, index) => pool.run<string>(taskOf(`v${String(index)}`))),
        )
        expect(results).toEqual(['v0', 'v1', 'v2', 'v3', 'v4', 'v5', 'v6'])
        // 槽位常驻复用：只起并发上限数量的子进程，而不是每个任务一个。
        expect(children).toHaveLength(2)
        expect(children.reduce((sum, child) => sum + child.kills, 0)).toBe(0)
        host.close()
        expect(children.every((child) => child.kills === 1)).toBe(true)
    })

    it('hash 池并发上限为 4', async () => {
        const { host } = createHost()
        const pool = host.createPool('hash')
        expect(pool.concurrency).toBe(4)
        const results = await Promise.all(
            Array.from({ length: 10 }, (_, index) =>
                pool.run<number>({ kind: 'hash', payload: { value: index } }),
            ),
        )
        // 假 worker 把 value 原样作为结果，数字载荷按 unknown 回传。
        expect(results).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
        host.close()
    })

    it('取消排队任务直接从队列移除并拒绝', async () => {
        const { host, children } = createHost()
        const pool = host.createPool('analyze')
        const first = pool.run<string>(taskOf('a'))
        const second = pool.run<string>(taskOf('b'))
        const controller = new AbortController()
        const third = pool.run<string>(taskOf('c'), controller.signal)
        controller.abort()
        await expect(third).rejects.toThrow('计算任务已取消')
        // 让两个运行中的任务完成即可释放槽位。
        await expect(Promise.all([first, second])).resolves.toEqual(['a', 'b'])
        expect(children).toHaveLength(2)
        expect(children.flatMap((child) => child.received)).toHaveLength(2)
        host.close()
    })

    it('取消运行中任务会终止槽位并允许后续任务重建进程', async () => {
        const { host, children } = createHost()
        const pool = host.createPool('analyze')
        const running = pool.run<string>(taskOf('keep'))
        const controller = new AbortController()
        const canceled = pool.run<string>(taskOf('cancel'), controller.signal)
        controller.abort()
        await expect(canceled).rejects.toThrow('计算任务已取消')
        await expect(running).resolves.toBe('keep')
        // 取消后槽位已移除；仍有空闲槽位时复用它，不额外启动进程。
        await expect(pool.run<string>(taskOf('after'))).resolves.toBe('after')
        expect(children.length).toBeLessThanOrEqual(2)
        host.close()
    })

    it('close 拒绝排队中与运行中的任务并终止全部子进程', async () => {
        const { host, children } = createHost()
        const pool = host.createPool('analyze')
        const running = pool.run<string>(taskOf('a'))
        const queued = pool.run<string>(taskOf('b'))
        const third = pool.run<string>(taskOf('c'))
        host.close()
        await expect(running).rejects.toThrow('计算宿主已关闭')
        await expect(queued).rejects.toThrow('计算宿主已关闭')
        await expect(third).rejects.toThrow('计算宿主已关闭')
        expect(children.every((child) => child.kills >= 1)).toBe(true)
        await expect(pool.run(taskOf('late'))).rejects.toThrow('计算宿主已关闭')
    })

    it('worker 崩溃只影响当前任务，下一次提交重建进程', async () => {
        const { host, children } = createHost({
            reply: (payload) => payload?.['value'] !== 'crash',
        })
        const pool = host.createPool('analyze')
        expect(children).toHaveLength(0)
        const pending = pool.run<string>(taskOf('crash'))
        expect(children).toHaveLength(1)
        const child = children[0]!
        child.emitExit(1)
        await expect(pending).rejects.toThrow('计算 utility 进程已退出 code=1')
        const retry = pool.run<string>(taskOf('retry'))
        expect(children).toHaveLength(2)
        children[1]!.emitMessage({ ok: true, result: 'ok' })
        await expect(retry).resolves.toBe('ok')
        host.close()
    })

    it('缺少 worker 文件时返回不可用错误', async () => {
        const { host } = createHost({ resolve: false })
        const pool = host.createPool('analyze')
        await expect(pool.run(taskOf('missing'))).rejects.toThrow('缺少计算 worker')
        host.close()
    })
})
