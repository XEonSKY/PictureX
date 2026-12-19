import { describe, expect, it } from 'vitest'
import { nextMacrotask } from '../../../../helpers/async.ts'
import {
    createComputePool,
    resolveComputeBackend,
} from '../../../../../src/main/engine/data/jobs/compute-pool.ts'

/**
 * 创建走主线程回退的线程池，便于精确控制任务时序。
 *
 * @param inline 任务实现
 * @returns 线程池
 */
function createInlinePool(inline: () => Promise<unknown>) {
    return createComputePool({
        size: 1,
        workerFile: 'missing-compute-worker.js',
        inline: async () => inline(),
        label: '测试',
    })
}

describe('计算线程池取消语义', () => {
    it('进入时已取消直接拒绝', async () => {
        const pool = createInlinePool(async () => 'ok')
        const controller = new AbortController()
        controller.abort()
        await expect(pool.run({ kind: 'hash', payload: {} }, controller.signal)).rejects.toThrow(
            '计算任务已取消',
        )
    })

    it('排队中的任务取消后移出队列且不再执行', async () => {
        let started = 0
        let release: () => void = () => undefined
        const gate = new Promise<void>((resolve) => {
            release = resolve
        })
        const pool = createInlinePool(async () => {
            started += 1
            await gate
            return 'ok'
        })
        const first = pool.run<string>({ kind: 'hash', payload: {} })
        const controller = new AbortController()
        const second = pool.run<string>({ kind: 'hash', payload: {} }, controller.signal)
        controller.abort()
        await expect(second).rejects.toThrow('计算任务已取消')
        release()
        await expect(first).resolves.toBe('ok')
        // 让出事件循环，确认队列中的任务确实没有被执行。
        await nextMacrotask()
        expect(started).toBe(1)
    })

    it('在途任务取消后拒绝且结果被丢弃', async () => {
        let release: () => void = () => undefined
        const gate = new Promise<void>((resolve) => {
            release = resolve
        })
        const pool = createInlinePool(async () => {
            await gate
            return 'late'
        })
        const controller = new AbortController()
        const pending = pool.run<string>({ kind: 'hash', payload: {} }, controller.signal)
        controller.abort()
        await expect(pending).rejects.toThrow('计算任务已取消')
        release()
        await nextMacrotask()
        expect(pool.concurrency).toBe(1)
    })
})

describe('计算后端选择', () => {
    it('PX_WORKER_POOL=child 选择子进程后端，其余回落线程', () => {
        expect(resolveComputeBackend({ PX_WORKER_POOL: 'child' })).toBe('child')
        expect(resolveComputeBackend({ PX_WORKER_POOL: 'threads' })).toBe('threads')
        expect(resolveComputeBackend({})).toBe('threads')
    })

    it('子进程后端在 worker 文件缺失时仍退回主线程内联', async () => {
        const pool = createComputePool({
            size: 1,
            workerFile: 'missing-compute-worker.js',
            inline: async () => 'inline-ok',
            label: '测试',
            backend: 'child',
        })
        expect(pool.usingWorkers).toBe(false)
        await expect(pool.run({ kind: 'hash', payload: {} })).resolves.toBe('inline-ok')
        await pool.close()
    })
})
