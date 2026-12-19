import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
    utilityProcess: { fork: vi.fn() },
}))

import { MainComputeHost, type ComputeHostChild } from '../../src/main/compute-host.ts'
import type { ComputePoolLike, ComputeTask } from '../../src/main/engine/data/jobs/compute-pool.ts'
import {
    RemoteComputePool,
    createRemoteComputeTransport,
    type RemoteComputeTransport,
} from '../../src/main/engine/data/jobs/remote-compute.ts'

/** 模拟 utilityProcess 子进程。 */
class FakeChild extends EventEmitter implements ComputeHostChild {
    pid: number | undefined = 1234
    readonly postMessage = vi.fn()
    readonly kill = vi.fn(() => {
        this.pid = undefined
        return true
    })

    /**
     * 回传一条结果消息。
     *
     * @param message 消息
     * @returns 无
     */
    reply(message: unknown): void {
        this.emit('message', message)
    }

    /**
     * 模拟进程退出。
     *
     * @param code 退出码
     * @returns 无
     */
    exit(code: number): void {
        this.pid = undefined
        this.emit('exit', code)
    }
}

const hashTask: ComputeTask = { kind: 'hash', payload: { path: '/a.jpg' } }

/** 等待主线程微任务（Promise 回调）执行完。 */
async function flush(): Promise<void> {
    await new Promise<void>((resolve) => {
        setImmediate(resolve)
    })
}

/**
 * 创建主进程计算宿主与子进程记录。
 *
 * @param options 覆盖解析器/启动器
 * @returns 宿主、发送记录与子进程列表
 */
function setupHost(
    options: {
        resolveWorker?: (file: string) => string | null
        spawnWorker?: (path: string, serviceName: string) => ComputeHostChild
    } = {},
): { host: MainComputeHost; posted: unknown[]; children: FakeChild[]; spawned: string[] } {
    const posted: unknown[] = []
    const children: FakeChild[] = []
    const spawned: string[] = []
    const host = new MainComputeHost({
        post: (message) => {
            posted.push(message)
        },
        resolveWorker: options.resolveWorker ?? ((file) => '/workers/' + file),
        spawnWorker:
            options.spawnWorker ??
            ((path) => {
                spawned.push(path)
                const child = new FakeChild()
                children.push(child)
                return child
            }),
    })
    return { host, posted, children, spawned }
}

describe('MainComputeHost（utilityProcess 计算宿主）', () => {
    it('按池启动对应 worker 并回传结果', async () => {
        const { host, posted, children, spawned } = setupHost()
        host.handleMessage({ kind: 'compute-run', pool: 'hash', id: 7, task: hashTask })
        expect(spawned).toEqual(['/workers/hash-worker.js'])
        expect(children[0]?.postMessage).toHaveBeenCalledWith({ task: hashTask })
        children[0]?.reply({ ok: true, result: 'sha256-value' })
        await flush()
        expect(posted).toEqual([
            { kind: 'compute-result', pool: 'hash', id: 7, ok: true, result: 'sha256-value' },
        ])
    })

    it('取消运行中任务会终止子进程并按取消返回，后续任务重建 worker', async () => {
        const { host, posted, children } = setupHost()
        host.handleMessage({ kind: 'compute-run', pool: 'analyze', id: 1, task: hashTask })
        host.handleMessage({ kind: 'compute-run', pool: 'analyze', id: 2, task: hashTask })
        host.handleMessage({ kind: 'compute-run', pool: 'analyze', id: 3, task: hashTask })
        // analyze 池并发 2：前两个已启动，第三个排队。
        expect(children).toHaveLength(2)
        host.handleMessage({ kind: 'compute-cancel', pool: 'analyze', id: 9 })
        expect(posted).toEqual([])
        expect(
            host.handleMessage({ kind: 'compute-cancel', pool: 'analyze', id: 1 }),
        ).toBeUndefined()
        expect(children[0]?.kill).toHaveBeenCalled()
        await flush()
        expect(posted.at(-1)).toMatchObject({ id: 1, ok: false, error: '计算任务已取消' })
        // 释放的槽位立即拉起排队中的第三个任务。
        expect(children).toHaveLength(3)
        children[2]?.reply({ ok: true, result: 'third' })
        await flush()
        expect(posted.at(-1)).toMatchObject({ id: 3, ok: true, result: 'third' })
        host.handleMessage({ kind: 'compute-cancel', pool: 'analyze', id: 2 })
        await flush()
        expect(posted.at(-1)).toMatchObject({ id: 2, ok: false, error: '计算任务已取消' })
    })

    it('worker 文件缺失或启动失败时标记 unavailable', async () => {
        const missing = setupHost({ resolveWorker: () => null })
        missing.host.handleMessage({ kind: 'compute-run', pool: 'hash', id: 1, task: hashTask })
        await flush()
        expect(missing.posted[0]).toMatchObject({ id: 1, ok: false, unavailable: true })

        const broken = setupHost({
            spawnWorker: () => {
                throw new Error('fork failed')
            },
        })
        broken.host.handleMessage({ kind: 'compute-run', pool: 'hash', id: 2, task: hashTask })
        await flush()
        expect(broken.posted[0]).toMatchObject({ id: 2, ok: false, unavailable: true })
    })

    it('worker 崩溃时当前任务失败，下一次提交重新启动', async () => {
        const { host, posted, children, spawned } = setupHost()
        host.handleMessage({ kind: 'compute-run', pool: 'hash', id: 1, task: hashTask })
        children[0]?.exit(137)
        await flush()
        expect(posted[0]).toMatchObject({ id: 1, ok: false })
        host.handleMessage({ kind: 'compute-run', pool: 'hash', id: 2, task: hashTask })
        expect(spawned).toHaveLength(2)
        expect(children[1]?.postMessage).toHaveBeenCalled()
    })

    it('close 终止全部子进程并拒绝在途任务', async () => {
        const { host, posted, children } = setupHost()
        host.handleMessage({ kind: 'compute-run', pool: 'hash', id: 1, task: hashTask })
        host.close()
        expect(children[0]?.kill).toHaveBeenCalled()
        await flush()
        expect(posted[0]).toMatchObject({ id: 1, ok: false, error: '计算宿主已关闭' })
    })
})

describe('RemoteComputePool（引擎侧代理池）', () => {
    it('经消息通道完成任务，取消时通知主进程', async () => {
        const posted: unknown[] = []
        let handler: ((message: unknown) => void) | null = null
        const transport: RemoteComputeTransport = {
            post: (message) => {
                posted.push(message)
                if ((message as { kind?: string }).kind === 'compute-run') {
                    queueMicrotask(() => {
                        handler?.({
                            kind: 'compute-result',
                            pool: 'hash',
                            id: 1,
                            ok: true,
                            result: 'ok',
                        })
                    })
                } else if ((message as { kind?: string }).kind === 'compute-cancel') {
                    queueMicrotask(() => {
                        handler?.({
                            kind: 'compute-result',
                            pool: 'hash',
                            id: 2,
                            ok: false,
                            error: '计算任务已取消',
                        })
                    })
                }
            },
            onMessage: (next) => {
                handler = next
            },
        }
        let fallbackCalls = 0
        const fallback = (): ComputePoolLike => ({
            concurrency: 1,
            run: async <T>() => {
                fallbackCalls += 1
                return 'fallback' as T
            },
            close: async () => undefined,
        })
        const pool = new RemoteComputePool({
            pool: 'hash',
            size: 2,
            label: '哈希',
            transport,
            fallback,
        })
        expect(pool.concurrency).toBe(2)
        await expect(pool.run<string>(hashTask)).resolves.toBe('ok')
        const controller = new AbortController()
        const pending = pool.run<string>(hashTask, controller.signal)
        controller.abort()
        await expect(pending).rejects.toThrow('计算任务已取消')
        expect(
            posted.filter((item) => (item as { kind?: string }).kind === 'compute-cancel'),
        ).toHaveLength(1)
        expect(fallbackCalls).toBe(0)
        await pool.close()
        expect(posted.at(-1)).toEqual({ kind: 'compute-close', pool: 'hash' })
    })

    it('主进程不可用时切换到本地回退池并重跑当前任务', async () => {
        let handler: ((message: unknown) => void) | null = null
        let remotePosts = 0
        const transport: RemoteComputeTransport = {
            post: (message) => {
                remotePosts += 1
                handler?.({
                    kind: 'compute-result',
                    pool: 'analyze',
                    id: (message as { id: number }).id,
                    ok: false,
                    error: '缺少 worker',
                    unavailable: true,
                })
            },
            onMessage: (next) => {
                handler = next
            },
        }
        let fallbackCalls = 0
        const fallback = (): ComputePoolLike => ({
            concurrency: 1,
            run: async <T>() => {
                fallbackCalls += 1
                return 'local' as T
            },
            close: async () => undefined,
        })
        const pool = new RemoteComputePool({
            pool: 'analyze',
            size: 1,
            label: '资产分析',
            transport,
            fallback,
        })
        await expect(pool.run<string>({ kind: 'analyze', payload: {} })).resolves.toBe('local')
        await expect(pool.run<string>({ kind: 'analyze', payload: {} })).resolves.toBe('local')
        expect(remotePosts).toBe(1)
        expect(fallbackCalls).toBe(2)
        await pool.close()
    })

    it('createRemoteComputeTransport 适配 parentPort 的 {data} 事件', () => {
        let listener: ((event: { data: unknown }) => void) | null = null
        const sent: unknown[] = []
        const transport = createRemoteComputeTransport({
            postMessage: (message) => sent.push(message),
            on: (_event, next) => {
                listener = next
            },
        })
        const received: unknown[] = []
        transport.onMessage((message) => received.push(message))
        const emit = listener as ((event: { data: unknown }) => void) | null
        emit?.({ data: { kind: 'compute-result', id: 5 } })
        transport.post({ kind: 'compute-run', id: 1 })
        expect(received).toEqual([{ kind: 'compute-result', id: 5 }])
        expect(sent).toEqual([{ kind: 'compute-run', id: 1 }])
    })
})
