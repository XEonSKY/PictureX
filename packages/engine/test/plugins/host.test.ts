import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createRouter, pluginManifestSchema, type RouteSchema } from '@picturex/contracts'
import { createEnginePluginHost } from '../../src/plugins/host.ts'

/** 临时代管目录，测试结束后统一删除。 */
const tempDirs: string[] = []

/**
 * 创建临时数据目录。
 *
 * @returns 目录绝对路径
 */
async function createDataDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'px-plugin-host-'))
    tempDirs.push(dir)
    return dir
}

/**
 * 构造插件 manifest。
 *
 * @param permissions 引擎侧权限
 * @returns manifest
 */
function manifestWith(permissions: readonly string[]) {
    return pluginManifestSchema.parse({
        id: 'probe',
        name: '探针',
        version: '1.0.0',
        apiVersion: 1,
        permissions: { engine: [...permissions], renderer: [] },
    })
}

/**
 * 创建带静默日志的宿主。
 *
 * @param permissions 引擎侧权限
 * @returns 宿主、路由器与事件收集器
 */
async function createHost(permissions: readonly string[]) {
    const dataDir = await createDataDir()
    const router = createRouter()
    const events: string[] = []
    const host = createEnginePluginHost({
        manifest: manifestWith(permissions),
        dataDir,
        logger: {
            debug: () => {},
            info: () => {},
            warn: () => {},
            error: () => {},
        },
        router,
        emit: (event) => {
            events.push(event.type)
        },
        registerTaskLauncher: () => () => {},
    })
    return { host, router, events }
}

afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
        await rm(dir, { recursive: true, force: true })
    }
})

describe('引擎插件宿主能力门面', () => {
    it('未声明的能力调用时报明确错误', async () => {
        const { host } = await createHost([])

        expect(() => host.storage.set('k', 1)).toThrow('未声明 storage 权限')
        expect(() => host.storage.get('k')).toThrow('未声明 storage 权限')
        expect(() => host.settings.get()).toThrow('未声明 settings 权限')
        expect(() =>
            host.events.emit({ type: 'plugins.changed', seq: 1, scope: 'renderer', at: 1 }),
        ).toThrow('未声明 events 权限')
        expect(() =>
            host.routes.get({ method: 'GET', path: '/x' } as RouteSchema, () => ({ ok: true })),
        ).toThrow('未声明 routes 权限')
        await expect(host.net.fetch('https://example.com')).rejects.toThrow('未声明 net 权限')
    })

    it('声明后可用，且路由带插件命名空间', async () => {
        const { host, router, events } = await createHost([
            'routes',
            'storage',
            'settings',
            'events',
            'net:fetch:example.com',
        ])

        host.storage.set('k', 1)
        expect(host.storage.get<number>('k')).toBe(1)
        expect(host.storage.delete('k')).toBe(true)

        host.settings.set({ enabled: true })
        expect(host.settings.get<{ enabled: boolean }>()).toEqual({ enabled: true })

        host.events.emit({ type: 'plugins.changed', seq: 1, scope: 'renderer', at: 1 })
        expect(events).toEqual(['plugins.changed'])

        host.routes.get({ method: 'GET', path: '/probe' } as RouteSchema, () => ({ ok: true }))
        const response = await router.handle({
            id: '1',
            method: 'GET',
            path: '/plugins/probe/probe',
            params: {},
            query: {},
            body: undefined,
        })
        expect(response.ok).toBe(true)
    })

    it('网络权限按域名匹配，越界域名被拒绝', async () => {
        const { host } = await createHost(['net:fetch:example.com'])

        // 未命中 allowlist 时在发出请求之前就拒绝，不会真的联网。
        await expect(host.net.fetch('https://other.example.org/a.png')).rejects.toThrow(
            '未声明访问 other.example.org',
        )
    })

    it('释放后撤销已注册路由', async () => {
        const { host, router } = await createHost(['routes'])
        host.routes.get({ method: 'GET', path: '/gone' } as RouteSchema, () => ({ ok: true }))

        await host.dispose()

        const response = await router.handle({
            id: '1',
            method: 'GET',
            path: '/plugins/probe/gone',
            params: {},
            query: {},
            body: undefined,
        })
        expect(response.ok).toBe(false)
    })
})
