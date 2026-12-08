import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createRouter, ok } from '@picturex/contracts'
import type { PluginDefinition, PluginHost } from '@picturex/runtime'
import { createPluginManager } from '../../src/plugins/manager.ts'

/** 临时代管目录，测试结束后统一删除。 */
const tempDirs: string[] = []

/**
 * 创建临时数据目录。
 *
 * @returns 目录绝对路径
 */
async function createTempDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'px-plugin-'))
    tempDirs.push(dir)
    return dir
}

/**
 * 创建只实现管理所需方法的插件宿主。
 *
 * @returns 假宿主与已装载标识集合
 */
function createFakeHost(): { host: PluginHost; active: Set<string> } {
    const active = new Set<string>()
    const disposers = new Map<string, (() => void)[]>()
    const host = {
        ctx: null,
        async start() {},
        async use(definition: PluginDefinition) {
            const effects: (() => void)[] = []
            const plugin = definition.plugin as {
                apply(ctx: { effect: (fn: () => () => void) => void }): void
            }
            plugin.apply({
                effect: (fn) => {
                    effects.push(fn())
                },
            })
            disposers.set(definition.id, effects)
            active.add(definition.id)
        },
        get: () => undefined,
        has: (id: string) => active.has(id),
        async remove(id: string) {
            active.delete(id)
            for (const dispose of disposers.get(id) ?? []) {
                dispose()
            }
            disposers.delete(id)
            return true
        },
        list: () => [],
        async dispose() {},
    } as unknown as PluginHost
    return { host, active }
}

afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
        await rm(dir, { recursive: true, force: true })
    }
})

describe('插件管理器', () => {
    it('安装、启用、调用路由并卸载', async () => {
        const dataDir = await createTempDir()
        const router = createRouter()
        const { host, active } = createFakeHost()
        const manager = createPluginManager({
            dataDir,
            host,
            router,
            logger: {
                debug: () => {},
                info: () => {},
                warn: () => {},
                error: () => {},
            },
            emit: () => {},
            registerTaskLauncher: () => () => {},
        })
        await manager.start()
        const source = resolve(import.meta.dirname, '../../../../examples/plugin-hello')
        await expect(manager.install({ source: 'directory', path: source })).rejects.toThrow(
            '安装前必须确认风险',
        )
        expect(manager.list()).toHaveLength(0)

        const installed = await manager.install({
            source: 'directory',
            acknowledgeRisk: true,
            path: source,
        })
        expect(installed.id).toBe('hello')
        expect(installed.dirName).toBe('hello@1.0.0')
        expect(installed.enabled).toBe(false)
        expect(installed.rendererEntry).toBe('./renderer.js')

        const enabled = await manager.setEnabled('hello', true)
        expect(enabled.status).toBe('active')
        expect(active.has('hello')).toBe(true)

        const response = await router.handle({
            id: '1',
            method: 'GET',
            path: '/plugins/hello/hello',
            params: {},
            query: {},
            body: undefined,
        })
        expect(response).toEqual(ok({ message: 'hello from plugin', plugin: 'hello' }))

        await manager.setEnabled('hello', false)
        expect(active.has('hello')).toBe(false)
        const missing = await router.handle({
            id: '2',
            method: 'GET',
            path: '/plugins/hello/hello',
            params: {},
            query: {},
            body: undefined,
        })
        expect(missing.ok).toBe(false)

        await manager.uninstall('hello', false)
        expect(manager.list()).toHaveLength(0)
        expect(existsSync(join(dataDir, 'plugins', 'hello@1.0.0'))).toBe(false)
    })

    it('预览安装返回清单与权限，且不落盘插件目录', async () => {
        const dataDir = await createTempDir()
        const router = createRouter()
        const { host } = createFakeHost()
        const manager = createPluginManager({
            dataDir,
            host,
            router,
            logger: {
                debug: () => {},
                info: () => {},
                warn: () => {},
                error: () => {},
            },
            emit: () => {},
            registerTaskLauncher: () => () => {},
        })
        await manager.start()
        const source = resolve(import.meta.dirname, '../../../../examples/plugin-hello')

        const preview = await manager.preview({ source: 'directory', path: source })
        expect(preview).toMatchObject({
            id: 'hello',
            version: '1.0.0',
            source: 'directory',
            hasEngine: true,
            hasRenderer: true,
            builtinConflict: false,
            installedVersion: null,
            replaces: false,
        })
        expect(preview.permissions.engine).toEqual(['routes', 'tasks'])
        expect(preview.permissions.renderer).toEqual(['engine.invoke', 'notify', 'navigate'])
        expect(existsSync(join(dataDir, 'plugins', 'hello@1.0.0'))).toBe(false)
        expect(manager.list()).toHaveLength(0)

        await manager.install({ source: 'directory', acknowledgeRisk: true, path: source })
        expect(manager.list()[0]?.permissions.engine).toEqual(['routes', 'tasks'])
    })

    it('拒绝含路径分隔符的插件版本', async () => {
        const dataDir = await createTempDir()
        const router = createRouter()
        const { host } = createFakeHost()
        const manager = createPluginManager({
            dataDir,
            host,
            router,
            logger: {
                debug: () => {},
                info: () => {},
                warn: () => {},
                error: () => {},
            },
            emit: () => {},
            registerTaskLauncher: () => () => {},
        })
        await manager.start()
        const source = await createTempDir()
        await writeFile(
            join(source, 'plugin.json'),
            JSON.stringify({ id: 'escape', name: '逃逸', version: '../escape', apiVersion: 1 }),
        )

        await expect(manager.preview({ source: 'directory', path: source })).rejects.toThrow(
            'plugin.json 校验失败',
        )
    })
})
