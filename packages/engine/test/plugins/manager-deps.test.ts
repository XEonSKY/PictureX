import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createRouter } from '@picturex/contracts'
import type { PluginDefinition, PluginHost } from '@picturex/runtime'
import { createPluginManager } from '../../src/plugins/manager.ts'

/** 临时代管目录，测试结束后统一删除。 */
const tempDirs: string[] = []

/**
 * 创建临时目录。
 *
 * @param prefix 目录前缀
 * @returns 目录绝对路径
 */
async function createTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
}

/**
 * 创建只实现管理所需方法的插件宿主，并记录装载顺序。
 *
 * @returns 假宿主、激活集合与装载顺序
 */
function createFakeHost(): {
    host: PluginHost
    active: Set<string>
    order: string[]
} {
    const active = new Set<string>()
    const order: string[] = []
    const disposers = new Map<string, (() => void)[]>()
    const host = {
        ctx: null,
        async start() {},
        async use(definition: PluginDefinition) {
            order.push(definition.id)
            const effects: (() => void)[] = []
            const plugin = definition.plugin as {
                apply(ctx: { effect: (fn: () => () => void) => void }): Promise<void>
            }
            await plugin.apply({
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
    return { host, active, order }
}

/**
 * 写一个可安装的插件目录（含清单与引擎入口）。
 *
 * @param root 插件根目录（不含 `plugins` 段）
 * @param manifest 清单覆盖项
 * @param code 引擎入口代码
 * @returns 插件目录绝对路径
 */
async function writePlugin(
    root: string,
    manifest: Record<string, unknown>,
    code: string,
): Promise<string> {
    const dir = join(root, `${String(manifest['id'])}-src`)
    await mkdir(dir, { recursive: true })
    await writeFile(
        join(dir, 'plugin.json'),
        JSON.stringify({
            name: String(manifest['id']),
            version: '1.0.0',
            apiVersion: 1,
            engine: './engine.js',
            permissions: { engine: [], renderer: [] },
            ...manifest,
        }),
    )
    await writeFile(join(dir, 'engine.js'), code)
    return dir
}

/**
 * 创建插件管理器，返回宿主与路由器以便断言。
 *
 * @param dataDir 引擎数据目录
 * @returns 管理器、假宿主与路由器
 */
function createManager(dataDir: string): {
    manager: ReturnType<typeof createPluginManager>
    active: Set<string>
    order: string[]
    router: ReturnType<typeof createRouter>
} {
    const router = createRouter()
    const { host, active, order } = createFakeHost()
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
    return { manager, active, order, router }
}

/**
 * 在插件根目录下直接铺一个已安装插件，并写入注册表启用状态。
 *
 * 用于验证「启动时按注册表装载」这条路径，不必走安装流程。
 *
 * @param dataDir 引擎数据目录
 * @param manifest 清单覆盖项
 * @param code 引擎入口代码
 * @param enabled 是否在注册表中启用
 * @returns 无
 */
async function seedInstalled(
    dataDir: string,
    manifest: Record<string, unknown>,
    code: string,
    enabled: boolean,
): Promise<void> {
    const version = String(manifest['version'] ?? '1.0.0')
    const dirName = `${String(manifest['id'])}@${version}`
    const dir = join(dataDir, 'plugins', dirName)
    await mkdir(dir, { recursive: true })
    await writeFile(
        join(dir, 'plugin.json'),
        JSON.stringify({
            name: String(manifest['id']),
            version,
            apiVersion: 1,
            engine: './engine.js',
            permissions: { engine: [], renderer: [] },
            ...manifest,
        }),
    )
    await writeFile(join(dir, 'engine.js'), code)
    const registryPath = join(dataDir, 'plugins.json')
    let registry: { version: 1; plugins: Record<string, unknown> }
    try {
        registry = JSON.parse(await readFile(registryPath, 'utf8')) as {
            version: 1
            plugins: Record<string, unknown>
        }
    } catch {
        registry = { version: 1, plugins: {} }
    }
    registry.plugins[String(manifest['id'])] = {
        dirName,
        source: 'directory',
        installedAt: 1,
        enabled,
    }
    await writeFile(registryPath, JSON.stringify(registry))
}

/** 一个什么都不做的插件入口。 */
const noopCode = 'export default function activate() { return { dispose() {} } }\n'

afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
        await rm(dir, { recursive: true, force: true })
    }
})

describe('插件依赖与生命周期', () => {
    it('启动时按依赖顺序装载，被依赖方在前', async () => {
        const dataDir = await createTempDir('px-plugin-deps-')
        await seedInstalled(dataDir, { id: 'zzz-core' }, noopCode, true)
        await seedInstalled(dataDir, { id: 'aaa-app', dependsOn: ['zzz-core'] }, noopCode, true)
        const { manager, order } = createManager(dataDir)

        await manager.start()

        expect(order).toEqual(['zzz-core', 'aaa-app'])
        const items = manager.list()
        expect(items.find((item) => item.id === 'aaa-app')?.status).toBe('active')
        expect(items.find((item) => item.id === 'aaa-app')?.dependsOn).toEqual(['zzz-core'])
    })

    it('循环依赖不装载，并保留具体环路描述', async () => {
        const dataDir = await createTempDir('px-plugin-cycle-')
        await seedInstalled(dataDir, { id: 'alpha', dependsOn: ['beta'] }, noopCode, true)
        await seedInstalled(dataDir, { id: 'beta', dependsOn: ['alpha'] }, noopCode, true)
        const { manager, active } = createManager(dataDir)

        await manager.start()

        expect(active.size).toBe(0)
        const alpha = manager.list().find((item) => item.id === 'alpha')
        expect(alpha?.status).toBe('failed')
        expect(alpha?.error).toContain('循环')
    })

    it('依赖缺失时给出可读原因', async () => {
        const dataDir = await createTempDir('px-plugin-missing-')
        await seedInstalled(dataDir, { id: 'solo', dependsOn: ['ghost'] }, noopCode, true)
        const { manager, active } = createManager(dataDir)

        await manager.start()

        expect(active.has('solo')).toBe(false)
        const solo = manager.list().find((item) => item.id === 'solo')
        expect(solo?.status).toBe('failed')
        expect(solo?.error).toBe('缺少依赖插件 ghost')
    })

    it('启用前检查依赖，未启用时拒绝', async () => {
        const dataDir = await createTempDir('px-plugin-enable-')
        const sourceRoot = await createTempDir('px-plugin-src-')
        const depDir = await writePlugin(sourceRoot, { id: 'dep' }, noopCode)
        const appDir = await writePlugin(sourceRoot, { id: 'app', dependsOn: ['dep'] }, noopCode)
        const { manager, active } = createManager(dataDir)
        await manager.start()
        await manager.install({ source: 'directory', acknowledgeRisk: true, path: depDir })
        await manager.install({ source: 'directory', acknowledgeRisk: true, path: appDir })

        await expect(manager.setEnabled('app', true)).rejects.toThrow('依赖插件 dep 未启用')
        expect(active.has('app')).toBe(false)

        await manager.setEnabled('dep', true)
        await manager.setEnabled('app', true)
        expect(active.has('app')).toBe(true)
    })

    it('被依赖的插件不能先禁用或卸载', async () => {
        const dataDir = await createTempDir('px-plugin-block-')
        const sourceRoot = await createTempDir('px-plugin-src-')
        const depDir = await writePlugin(sourceRoot, { id: 'base' }, noopCode)
        const appDir = await writePlugin(sourceRoot, { id: 'child', dependsOn: ['base'] }, noopCode)
        const { manager } = createManager(dataDir)
        await manager.start()
        await manager.install({ source: 'directory', acknowledgeRisk: true, path: depDir })
        await manager.install({ source: 'directory', acknowledgeRisk: true, path: appDir })
        await manager.setEnabled('base', true)
        await manager.setEnabled('child', true)

        await expect(manager.setEnabled('base', false)).rejects.toThrow('child')
        await expect(manager.uninstall('base', false)).rejects.toThrow('child')

        // 反向顺序可以拆开，说明拒绝只针对「还在被依赖」的状态。
        await manager.setEnabled('child', false)
        await manager.setEnabled('base', false)
        expect(manager.list().find((item) => item.id === 'base')?.enabled).toBe(false)
    })

    it('激活中途抛错时撤销已注册的路由', async () => {
        const dataDir = await createTempDir('px-plugin-rollback-')
        const sourceRoot = await createTempDir('px-plugin-src-')
        const boomDir = await writePlugin(
            sourceRoot,
            { id: 'boom', permissions: { engine: ['routes'], renderer: [] } },
            `export default function activate(host) {
                host.routes.get({ method: 'GET', path: '/ping' }, () => ({ ok: true }))
                throw new Error('激活失败')
            }`,
        )
        const { manager, router } = createManager(dataDir)
        await manager.start()
        await manager.install({ source: 'directory', acknowledgeRisk: true, path: boomDir })

        const summary = await manager.setEnabled('boom', true)

        expect(summary.status).toBe('failed')
        expect(summary.error).toContain('激活失败')
        const response = await router.handle({
            id: '1',
            method: 'GET',
            path: '/plugins/boom/ping',
            params: {},
            query: {},
            body: undefined,
        })
        expect(response.ok).toBe(false)
    })

    it('未声明权限的能力在调用时报错，而不是静默可用', async () => {
        const dataDir = await createTempDir('px-plugin-perm-')
        const sourceRoot = await createTempDir('px-plugin-src-')
        const deniedDir = await writePlugin(
            sourceRoot,
            { id: 'denied' },
            `export default function activate(host) {
                host.storage.set('k', 1)
                return { dispose() {} }
            }`,
        )
        const allowedDir = await writePlugin(
            sourceRoot,
            { id: 'allowed', permissions: { engine: ['storage'], renderer: [] } },
            `export default function activate(host) {
                host.storage.set('k', 1)
                return { dispose() {} }
            }`,
        )
        const { manager } = createManager(dataDir)
        await manager.start()
        await manager.install({ source: 'directory', acknowledgeRisk: true, path: deniedDir })
        await manager.install({ source: 'directory', acknowledgeRisk: true, path: allowedDir })

        const denied = await manager.setEnabled('denied', true)
        expect(denied.status).toBe('failed')
        expect(denied.error).toContain('未声明 storage 权限')

        const allowed = await manager.setEnabled('allowed', true)
        expect(allowed.status).toBe('active')
    })

    it('预览未就绪的依赖会列出来', async () => {
        const dataDir = await createTempDir('px-plugin-preview-')
        const sourceRoot = await createTempDir('px-plugin-src-')
        const appDir = await writePlugin(
            sourceRoot,
            { id: 'needs', dependsOn: ['absent'] },
            noopCode,
        )
        const { manager } = createManager(dataDir)
        await manager.start()

        const preview = await manager.preview({ source: 'directory', path: appDir })

        expect(preview.dependsOn).toEqual(['absent'])
        expect(preview.missingDependencies).toEqual(['absent'])
    })

    it('拒绝依赖自身的清单', async () => {
        const dataDir = await createTempDir('px-plugin-self-')
        const sourceRoot = await createTempDir('px-plugin-src-')
        const selfDir = await writePlugin(sourceRoot, { id: 'loop', dependsOn: ['loop'] }, noopCode)
        const { manager } = createManager(dataDir)
        await manager.start()

        await expect(manager.preview({ source: 'directory', path: selfDir })).rejects.toThrow(
            '插件不能依赖自身',
        )
    })
})
