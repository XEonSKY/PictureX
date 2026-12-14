import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createRouter } from '@picturex/contracts'
import type { PluginHost } from '@picturex/runtime'
import { createPluginManager } from '../../src/plugins/manager.ts'
import {
    readSettingsForm,
    readSettingsValues,
    withSettingsDefaults,
    writeSettingsValues,
} from '../../src/plugins/settings-form.ts'

/** 临时代管目录，测试结束后统一删除。 */
const tempDirs: string[] = []

/**
 * 创建临时目录。
 *
 * @returns 目录绝对路径
 */
async function createTempDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'px-plugin-settings-'))
    tempDirs.push(dir)
    return dir
}

/** 一份最小的设置表单。 */
const formDocument = {
    title: '示例设置',
    fields: [
        { key: 'enabled', type: 'boolean', title: '启用', default: true },
        { key: 'count', type: 'number', title: '数量', minimum: 1, maximum: 9, default: 3 },
        {
            key: 'mode',
            type: 'select',
            title: '模式',
            options: [
                { value: 'a', label: 'A' },
                { value: 'b', label: 'B' },
            ],
            default: 'a',
        },
    ],
}

/**
 * 创建只实现管理所需方法的插件宿主。
 *
 * @returns 假宿主
 */
function createFakeHost(): PluginHost {
    return {
        ctx: null,
        async start() {},
        async use() {},
        get: () => undefined,
        has: () => false,
        async remove() {
            return true
        },
        list: () => [],
        async dispose() {},
    } as unknown as PluginHost
}

/**
 * 创建插件管理器与路由器。
 *
 * @param dataDir 引擎数据目录
 * @returns 管理器与路由器
 */
function createManager(dataDir: string): {
    manager: ReturnType<typeof createPluginManager>
    router: ReturnType<typeof createRouter>
} {
    const router = createRouter()
    const manager = createPluginManager({
        dataDir,
        host: createFakeHost(),
        router,
        logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
        emit: () => {},
        registerTaskLauncher: () => () => {},
    })
    return { manager, router }
}

/**
 * 直接铺一个已安装、已启用的插件，可附带设置表单文件。
 *
 * @param dataDir 引擎数据目录
 * @param settingsFile 表单相对路径；提供时写入表单并声明到 manifest
 * @returns 无
 */
async function seedPlugin(dataDir: string, settingsFile?: string): Promise<void> {
    const dir = join(dataDir, 'plugins', 'demo@1.0.0')
    await mkdir(dir, { recursive: true })
    const manifest: Record<string, unknown> = {
        id: 'demo',
        name: 'Demo',
        version: '1.0.0',
        apiVersion: 1,
        engine: './engine.js',
        permissions: { engine: [], renderer: [] },
    }
    if (settingsFile) {
        manifest['contributes'] = { settings: settingsFile }
        const target = resolve(dir, settingsFile)
        await mkdir(resolve(target, '..'), { recursive: true })
        await writeFile(target, JSON.stringify(formDocument))
    }
    await writeFile(join(dir, 'plugin.json'), JSON.stringify(manifest))
    await writeFile(
        join(dir, 'engine.js'),
        'export default function activate() { return { dispose() {} } }\n',
    )
    await writeFile(
        join(dataDir, 'plugins.json'),
        JSON.stringify({
            version: 1,
            plugins: {
                demo: { dirName: 'demo@1.0.0', source: 'directory', installedAt: 1, enabled: true },
            },
        }),
    )
}

afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
        await rm(dir, { recursive: true, force: true })
    }
})

describe('readSettingsForm', () => {
    it('读取并校验表单定义', async () => {
        const dir = await createTempDir()
        await writeFile(join(dir, 'form.json'), JSON.stringify(formDocument))
        const form = await readSettingsForm(dir, {
            id: 'demo',
            name: 'Demo',
            version: '1.0.0',
            apiVersion: 1,
            contributes: { settings: './form.json' },
        } as never)
        expect(form?.title).toBe('示例设置')
        expect(form?.fields).toHaveLength(3)
    })

    it('越界路径与损坏文件视为未声明', async () => {
        const dir = await createTempDir()
        const manifest = (settings: string) =>
            ({
                id: 'demo',
                name: 'Demo',
                version: '1.0.0',
                apiVersion: 1,
                contributes: { settings },
            }) as never
        expect(await readSettingsForm(dir, manifest('../../etc/passwd'))).toBeNull()
        await writeFile(join(dir, 'bad.json'), '{ not json')
        expect(await readSettingsForm(dir, manifest('./bad.json'))).toBeNull()
    })
})

describe('设置值读写', () => {
    it('默认值补全、脏值清洗与落盘回读', async () => {
        const dataDir = await createTempDir()
        const form = {
            title: 't',
            fields: [
                { key: 'enabled', type: 'boolean' as const, title: '启用', default: false },
                { key: 'count', type: 'number' as const, title: '数量', default: 3 },
            ],
        }
        expect(withSettingsDefaults(form, { count: 7 })).toEqual({ enabled: false, count: 7 })
        expect(withSettingsDefaults(form, { enabled: '不是布尔' })).toEqual({
            enabled: false,
            count: 3,
        })
        writeSettingsValues(dataDir, 'demo', { enabled: true })
        expect(readSettingsValues(dataDir, 'demo')).toEqual({ enabled: true })
    })
})

describe('插件设置路由', () => {
    it('未声明表单的插件读取设置返回 404', async () => {
        const dataDir = await createTempDir()
        await seedPlugin(dataDir)
        const { manager } = createManager(dataDir)
        await manager.start()
        await expect(manager.getSettings('demo')).rejects.toThrow('插件未声明设置表单')
    })

    it('读取表单与默认值，校验后写入并回读', async () => {
        const dataDir = await createTempDir()
        await seedPlugin(dataDir, './settings.json')
        const { manager } = createManager(dataDir)
        await manager.start()

        const initial = await manager.getSettings('demo')
        expect(initial.form.fields).toHaveLength(3)
        expect(initial.values).toEqual({ enabled: true, count: 3, mode: 'a' })

        const saved = await manager.updateSettings('demo', { enabled: false, count: 5, mode: 'b' })
        expect(saved.values).toEqual({ enabled: false, count: 5, mode: 'b' })
        expect((await manager.getSettings('demo')).values).toEqual({
            enabled: false,
            count: 5,
            mode: 'b',
        })

        // 校验失败不应改动磁盘上的既有值。
        await expect(manager.updateSettings('demo', { count: 99 })).rejects.toThrow('不能大于')
        expect((await manager.getSettings('demo')).values.count).toBe(5)
    })

    it('清单摘要里的 hasSettings 与表单文件存在性一致', async () => {
        const dataDir = await createTempDir()
        await seedPlugin(dataDir, './settings.json')
        const { manager } = createManager(dataDir)
        await manager.start()
        const summary = manager.list().find((item) => item.id === 'demo')
        expect(summary?.hasSettings).toBe(true)
    })
})
