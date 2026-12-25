import { describe, expect, it, vi } from 'vitest'
import { createResource, invalidateResource } from '../../../src/renderer/util/resource'

describe('createResource', () => {
    it('缓存结果并复用同一个实例', async () => {
        let calls = 0
        const resource = createResource('test.cache', async () => {
            calls += 1
            return calls
        })
        expect(await resource.ensure()).toBe(1)
        expect(await resource.ensure()).toBe(1)
        expect(calls).toBe(1)
        expect(resource.loaded()).toBe(true)
        expect(createResource('test.cache', async () => 99)).toBe(resource)
    })

    it('并发调用共享同一个请求', async () => {
        let calls = 0
        const gate: { resolve?: (value: string) => void } = {}
        const resource = createResource('test.concurrent', () => {
            calls += 1
            return new Promise<string>((resolve) => {
                gate.resolve = resolve
            })
        })
        const first = resource.ensure()
        const second = resource.ensure()
        expect(calls).toBe(1)
        gate.resolve?.('ok')
        await expect(first).resolves.toBe('ok')
        await expect(second).resolves.toBe('ok')
    })

    it('失效后重新读取，并保留失败错误', async () => {
        let calls = 0
        const resource = createResource('test.invalidate', async () => {
            calls += 1
            if (calls === 2) {
                throw new Error('boom')
            }
            return calls
        })
        expect(await resource.ensure()).toBe(1)
        resource.invalidate()
        expect(await resource.ensure()).toBeNull()
        expect(resource.error.value).toBe('boom')
        expect(await resource.ensure({ force: true })).toBe(3)
    })

    it('读取期间失效会丢弃过期结果', async () => {
        const gate: { resolve?: (value: number) => void } = {}
        const resource = createResource('test.generation', () => {
            return new Promise<number>((resolve) => {
                gate.resolve = resolve
            })
        })
        const pending = resource.ensure()
        resource.invalidate()
        gate.resolve?.(42)
        await expect(pending).resolves.toBeNull()
        expect(resource.data.value).toBeNull()
    })

    it('失效后旧请求收尾不会清掉新请求的 pending', async () => {
        let calls = 0
        const gates: { resolve?: (value: number) => void }[] = []
        const resource = createResource('test.race', () => {
            calls += 1
            return new Promise<number>((resolve) => {
                gates.push({ resolve })
            })
        })
        const stale = resource.ensure()
        resource.invalidate()
        const fresh = resource.ensure()
        expect(resource.loading.value).toBe(true)

        // 旧请求此时结束：不能把新请求的句柄清空，也不能把 loading 关掉。
        gates[0]?.resolve?.(1)
        await expect(stale).resolves.toBeNull()
        expect(resource.loading.value).toBe(true)
        expect(resource.loaded()).toBe(false)

        // 新请求仍在复用中，不会再次发起。
        const again = resource.ensure()
        expect(calls).toBe(2)

        gates[1]?.resolve?.(2)
        await expect(fresh).resolves.toBe(2)
        await expect(again).resolves.toBe(2)
        expect(resource.loading.value).toBe(false)
    })

    it('失效保留旧值用于占位，reset 才清空数据', async () => {
        let calls = 0
        const resource = createResource('test.keepOld', async () => {
            calls += 1
            return `v${String(calls)}`
        })
        expect(await resource.ensure()).toBe('v1')
        resource.invalidate()
        expect(resource.loaded()).toBe(false)
        expect(resource.data.value).toBe('v1')
        expect(await resource.ensure()).toBe('v2')
        resource.reset()
        expect(resource.loaded()).toBe(false)
        expect(resource.data.value).toBeNull()
    })

    it('按前缀批量失效', async () => {
        const spyA = vi.fn(async () => 1)
        const spyB = vi.fn(async () => 2)
        createResource('group.a', spyA)
        createResource('group.b', spyB)
        const { invalidateResources } = await import('../../../src/renderer/util/resource')
        invalidateResources('group.')
        invalidateResource('group.a')
        expect(spyA).not.toHaveBeenCalled()
    })
})
