import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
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
 * 创建只实现管理所需方法的插件宿主。
 *
 * @returns 假宿主与激活集合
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
    return { host, active }
}

/**
 * 创建插件管理器。
 *
 * @param dataDir 引擎数据目录
 * @returns 管理器、假宿主与路由器
 */
function createManager(dataDir: string): {
    manager: ReturnType<typeof createPluginManager>
    active: Set<string>
    router: ReturnType<typeof createRouter>
} {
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
    return { manager, active, router }
}

/**
 * 写一个插件源目录。
 *
 * @param root 源目录
 * @param id 插件标识
 * @param options 清单覆盖项、引擎代码与钩子代码
 * @returns 插件目录绝对路径
 */
async function writePlugin(
    root: string,
    id: string,
    options: {
        manifest?: Record<string, unknown>
        engine?: string
        hooks?: Record<string, string>
    } = {},
): Promise<string> {
    const dir = join(root, `${id}-src`)
    await mkdir(dir, { recursive: true })
    const hooks = options.hooks ?? {}
    await writeFile(
        join(dir, 'plugin.json'),
        JSON.stringify({
            id,
            name: id,
            version: '1.0.0',
            apiVersion: 1,
            engine: './engine.js',
            permissions: { engine: [], renderer: [] },
            hooks: Object.fromEntries(
                Object.keys(hooks).map((name) => [name, `./hooks/${name}.js`]),
            ),
            ...options.manifest,
        }),
    )
    await writeFile(
        join(dir, 'engine.js'),
        options.engine ?? 'export default function activate() { return { dispose() {} } }\n',
    )
    for (const [name, code] of Object.entries(hooks)) {
        await mkdir(join(dir, 'hooks'), { recursive: true })
        await writeFile(join(dir, 'hooks', `${name}.js`), code)
    }
    return dir
}

afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
        await rm(dir, { recursive: true, force: true })
    }
})

describe('插件生命周期钩子', () => {
    it('安装只登记文件，首次启用时才执行 install 钩子', async () => {
        const dataDir = await createTempDir('px-plugin-hook-install-')
        const sourceRoot = await createTempDir('px-plugin-src-')
        const source = await writePlugin(sourceRoot, 'hooky', {
            manifest: { permissions: { engine: ['settings'], renderer: [] } },
            hooks: {
                install:
                    'export function install(host) { host.settings.set({ installed: host.manifest.version }) }',
            },
        })
        const { manager } = createManager(dataDir)
        await manager.start()

        await manager.install({ source: 'directory', acknowledgeRisk: true, path: source })

        // 用户点「启用」之前不执行任何插件代码。
        expect(existsSync(join(dataDir, 'plugins', 'hooky@1.0.0'))).toBe(true)
        expect(existsSync(join(dataDir, 'plugin-data', 'hooky', 'settings.json'))).toBe(false)

        await manager.setEnabled('hooky', true)

        const settings = JSON.parse(
            await readFile(join(dataDir, 'plugin-data', 'hooky', 'settings.json'), 'utf8'),
        ) as { installed?: string }
        expect(settings.installed).toBe('1.0.0')

        // 只跑一次：重新启用不会重复执行安装钩子。
        await manager.setEnabled('hooky', false)
        await manager.setEnabled('hooky', true)
        const again = JSON.parse(
            await readFile(join(dataDir, 'plugin-data', 'hooky', 'settings.json'), 'utf8'),
        ) as { installed?: string }
        expect(again.installed).toBe('1.0.0')
    })

    it('install 钩子失败时保持已安装未启用，可以重新启用', async () => {
        const dataDir = await createTempDir('px-plugin-hook-rollback-')
        const sourceRoot = await createTempDir('px-plugin-src-')
        const source = await writePlugin(sourceRoot, 'badhook', {
            hooks: { install: 'export function install() { throw new Error("迁移失败") }' },
        })
        const { manager } = createManager(dataDir)
        await manager.start()

        await manager.install({ source: 'directory', acknowledgeRisk: true, path: source })

        await expect(manager.setEnabled('badhook', true)).rejects.toThrow('插件安装钩子失败')
        // 插件目录仍在（用户可卸载或修复后重试），但状态是未启用。
        expect(existsSync(join(dataDir, 'plugins', 'badhook@1.0.0'))).toBe(true)
        const listed = manager.list()
        expect(listed).toHaveLength(1)
        expect(listed[0]?.enabled).toBe(false)
    })

    it('卸载时执行 uninstall 钩子，且不阻断删除', async () => {
        const dataDir = await createTempDir('px-plugin-hook-uninstall-')
        const sourceRoot = await createTempDir('px-plugin-src-')
        const source = await writePlugin(sourceRoot, 'leaver', {
            manifest: { permissions: { engine: ['settings'], renderer: [] } },
            hooks: {
                uninstall:
                    'export function uninstall(host, context) { host.settings.set({ removeData: context.removeData === true }) }',
            },
        })
        const { manager } = createManager(dataDir)
        await manager.start()
        await manager.install({ source: 'directory', acknowledgeRisk: true, path: source })

        await manager.uninstall('leaver', false)

        const settings = JSON.parse(
            await readFile(join(dataDir, 'plugin-data', 'leaver', 'settings.json'), 'utf8'),
        ) as { removeData?: boolean }
        expect(settings.removeData).toBe(false)
        expect(existsSync(join(dataDir, 'plugins', 'leaver@1.0.0'))).toBe(false)
    })

    it('版本变化后先跑 upgrade 钩子再装载', async () => {
        const dataDir = await createTempDir('px-plugin-hook-upgrade-')
        const sourceRoot = await createTempDir('px-plugin-src-')
        const source = await writePlugin(sourceRoot, 'upgrader', {
            manifest: { permissions: { engine: ['settings'], renderer: [] } },
            hooks: {
                upgrade:
                    'export function upgrade(host, context) { host.settings.set({ from: context.from, to: context.to }) }',
            },
        })
        const { manager } = createManager(dataDir)
        await manager.start()
        await manager.install({ source: 'directory', acknowledgeRisk: true, path: source })
        // 模拟「旧版本装过、这次换了新版本」：注册表里记着 0.9.0。
        const registry = JSON.parse(await readFile(join(dataDir, 'plugins.json'), 'utf8')) as {
            plugins: Record<string, { version?: string }>
        }
        const entry = registry.plugins['upgrader']
        expect(entry).toBeDefined()
        if (entry) {
            entry.version = '0.9.0'
        }
        await writeFile(join(dataDir, 'plugins.json'), JSON.stringify(registry))

        // 注册表是启动时读进内存的：换一个管理器实例，等价于「重开应用」。
        const restarted = createManager(dataDir)
        await restarted.manager.start()
        await restarted.manager.setEnabled('upgrader', true)

        const settings = JSON.parse(
            await readFile(join(dataDir, 'plugin-data', 'upgrader', 'settings.json'), 'utf8'),
        ) as { from?: string; to?: string }
        expect(settings).toEqual({ from: '0.9.0', to: '1.0.0' })
    })
})

describe('插件跨插件服务', () => {
    it('依赖方按顺序拿到提供方注册的服务', async () => {
        const dataDir = await createTempDir('px-plugin-service-')
        const sourceRoot = await createTempDir('px-plugin-src-')
        const providerDir = await writePlugin(sourceRoot, 'provider', {
            manifest: { permissions: { engine: ['services'], renderer: [] } },
            engine: `export default function activate(host) {
                host.services.provide('demo.greeting', { text: '来自提供方' })
                return { dispose() {} }
            }`,
        })
        const consumerDir = await writePlugin(sourceRoot, 'consumer', {
            manifest: {
                dependsOn: ['provider'],
                permissions: { engine: ['services', 'routes'], renderer: [] },
            },
            engine: `export default function activate(host) {
                const greeting = host.services.get('demo.greeting')
                host.routes.get({ method: 'GET', path: '/greet' }, () => ({
                    text: greeting?.text ?? null,
                }))
                return { dispose() {} }
            }`,
        })
        const { manager, router } = createManager(dataDir)
        await manager.start()
        await manager.install({ source: 'directory', acknowledgeRisk: true, path: providerDir })
        await manager.install({ source: 'directory', acknowledgeRisk: true, path: consumerDir })
        await manager.setEnabled('provider', true)
        await manager.setEnabled('consumer', true)

        const response = await router.handle({
            id: '1',
            method: 'GET',
            path: '/plugins/consumer/greet',
            params: {},
            query: {},
            body: undefined,
        })

        expect(response.ok).toBe(true)
        if (response.ok) {
            expect(response.data).toEqual({ text: '来自提供方' })
        }
    })

    it('未声明 services 权限时拒绝注册', async () => {
        const dataDir = await createTempDir('px-plugin-service-deny-')
        const sourceRoot = await createTempDir('px-plugin-src-')
        const source = await writePlugin(sourceRoot, 'sneaky', {
            engine: `export default function activate(host) {
                host.services.provide('demo.x', {})
                return { dispose() {} }
            }`,
        })
        const { manager } = createManager(dataDir)
        await manager.start()
        await manager.install({ source: 'directory', acknowledgeRisk: true, path: source })

        const summary = await manager.setEnabled('sneaky', true)

        expect(summary.status).toBe('failed')
        expect(summary.error).toContain('未声明 services 权限')
    })
})
