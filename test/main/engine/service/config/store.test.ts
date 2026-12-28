import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { settingsSchema } from '../../../../../src/renderer/contracts'
import { configKeyToPath, type ConfigPath } from '../../../../../src/main/service/config/groups.ts'
import { createConfigStore, readConfigFile } from '../../../../../src/main/service/config/store.ts'

let directories: string[] = []

/**
 * 创建临时配置目录。
 *
 * @returns 配置目录绝对路径
 */
function makeDirectory(): string {
    const directory = mkdtempSync(join(tmpdir(), 'picturex-config-'))
    directories.push(directory)
    return directory
}

afterEach(() => {
    for (const directory of directories) {
        rmSync(directory, { recursive: true, force: true })
    }
    directories = []
})

describe('ConfigStore 分组配置', () => {
    it('文件缺失时返回默认值', () => {
        const store = createConfigStore({ filePath: join(makeDirectory(), 'config.json') })
        expect(store.version).toBe(0)
        expect(store.dataDir).toBeNull()
        expect(store.get('developer.developerMode')).toBe(false)
        expect(store.snapshot()).toEqual(settingsSchema.parse({}))
    })

    it('按点路径写入并落盘为分组结构', () => {
        const directory = makeDirectory()
        const filePath = join(directory, 'config.json')
        const store = createConfigStore({ filePath })

        store.set('developer.developerMode', true)
        store.set('browsing.thumbnailQuality', 90)
        store.flushSync()

        const raw = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>
        expect(raw['version']).toBe(0)
        expect(raw['settings']).toBeUndefined()
        expect(raw['developer']).toEqual(expect.objectContaining({ developerMode: true }))
        expect(raw['browsing']).toEqual(expect.objectContaining({ thumbnailQuality: 90 }))
        expect(store.get('developer.developerMode')).toBe(true)
    })

    it('按分组批量写入并通知订阅者', () => {
        const store = createConfigStore({ filePath: join(makeDirectory(), 'config.json') })
        const changes: (readonly ConfigPath[])[] = []
        const unsubscribe = store.subscribe((_settings, changed) => {
            changes.push(changed)
        })

        store.patch('network', { proxyMode: 'none', proxyScope: 'modules' })

        expect(store.get('network.proxyMode')).toBe('none')
        expect(store.get('network.proxyScope')).toBe('modules')
        expect(changes).toHaveLength(1)
        expect(changes[0]).toEqual(['network.proxyMode', 'network.proxyScope'])
        store.flushSync()
        unsubscribe()
    })

    it('拒绝非法取值', () => {
        const store = createConfigStore({ filePath: join(makeDirectory(), 'config.json') })
        expect(() => store.set('browsing.thumbnailQuality', 500)).toThrow(TypeError)
        expect(() => store.patch('network', { proxyMode: 'bogus' as never })).toThrow(TypeError)
    })

    it('替换完整设置并保留数据目录指针', () => {
        const filePath = join(makeDirectory(), 'config.json')
        const store = createConfigStore({ filePath })
        const settings = { ...store.snapshot(), theme: 'dark' as const }

        store.replaceAll({ dataDir: 'D:/Pictures', settings })
        store.flushSync()

        expect(store.dataDir).toBe('D:/Pictures')
        expect(store.get('appearance.theme')).toBe('dark')
        expect(readConfigFile(filePath).dataDir).toBe('D:/Pictures')
    })

    it('损坏文件先备份再回退默认值', () => {
        const directory = makeDirectory()
        const filePath = join(directory, 'config.json')
        writeFileSync(filePath, '{ 不是 JSON', 'utf8')

        const store = createConfigStore({ filePath })

        expect(store.get('appearance.theme')).toBe('system')
        expect(readdirNames(directory).some((name) => name.includes('.corrupt-'))).toBe(true)
    })

    it('两个进程先后保存时按字段级合并，不互相回退', () => {
        const directory = makeDirectory()
        const filePath = join(directory, 'config.json')
        // 同路径两个独立实例，等价于主进程与引擎进程各自缓存一份快照。
        const mainProcess = createConfigStore({ filePath })
        const engineProcess = createConfigStore({ filePath })

        engineProcess.set('appearance.theme', 'dark')
        engineProcess.flushSync()
        // 主进程的 snapshot 仍是磁盘加载时的旧值，此时保存自己的字段不应覆盖主题。
        expect(mainProcess.get('appearance.theme')).toBe('system')
        mainProcess.set('network.proxyMode', 'none')
        mainProcess.flushSync()

        const disk = readConfigFile(filePath)
        expect(disk.settings.theme).toBe('dark')
        expect(disk.settings.proxyMode).toBe('none')
    })

    it('完整保存只覆盖真正变化的字段', () => {
        const directory = makeDirectory()
        const filePath = join(directory, 'config.json')
        const engineProcess = createConfigStore({ filePath })
        engineProcess.set('appearance.theme', 'dark')
        engineProcess.flushSync()

        // 主进程用旧快照整份保存，但只有它改过的选项会写盘。
        const mainProcess = createConfigStore({ filePath })
        const stale = { ...mainProcess.snapshot(), proxyMode: 'none' as const }
        mainProcess.replace(stale)
        mainProcess.flushSync()

        const disk = readConfigFile(filePath)
        expect(disk.settings.theme).toBe('dark')
        expect(disk.settings.proxyMode).toBe('none')
    })

    it('切换数据目录只改指针，不动引擎刚保存的设置', () => {
        const directory = makeDirectory()
        const filePath = join(directory, 'config.json')
        const engineProcess = createConfigStore({ filePath })
        engineProcess.set('appearance.language', 'en-US')
        engineProcess.flushSync()

        const mainProcess = createConfigStore({ filePath })
        mainProcess.setDataDir('D:/Pictures')
        mainProcess.flushSync()

        const disk = readConfigFile(filePath)
        expect(disk.dataDir).toBe('D:/Pictures')
        expect(disk.settings.language).toBe('en-US')
    })

    it('写盘后不残留临时文件', () => {
        const directory = makeDirectory()
        const filePath = join(directory, 'config.json')
        const store = createConfigStore({ filePath })

        store.set('appearance.theme', 'light')

        expect(readdirNames(directory).filter((name) => name.endsWith('.tmp'))).toHaveLength(0)
        store.flushSync()
        expect(readdirNames(directory).filter((name) => name.endsWith('.tmp'))).toHaveLength(0)
    })

    it('同步连续写入先合并，flush 前不落盘，flush 后一次写出全部字段', () => {
        const directory = makeDirectory()
        const filePath = join(directory, 'config.json')
        const store = createConfigStore({ filePath })

        store.set('appearance.theme', 'dark')
        store.set('network.proxyMode', 'none')
        store.set('browsing.thumbnailQuality', 90)

        // 合并窗口内磁盘尚未创建；内存读取立即可见。
        expect(readdirNames(directory)).toHaveLength(0)
        expect(store.get('appearance.theme')).toBe('dark')

        store.flushSync()
        const disk = readConfigFile(filePath)
        expect(disk.settings.theme).toBe('dark')
        expect(disk.settings.proxyMode).toBe('none')
        expect(disk.settings.thumbnailQuality).toBe(90)
    })

    it('每个扁平设置键都有唯一分组路径', () => {
        const keys = Object.keys(settingsSchema.shape)
        expect(Object.keys(configKeyToPath)).toHaveLength(keys.length)
        for (const key of keys) {
            expect(configKeyToPath[key as keyof typeof configKeyToPath]).toBeTruthy()
        }
    })

    it('异步 flush 按字段级合并写盘，且不残留临时文件', async () => {
        const directory = makeDirectory()
        const filePath = join(directory, 'config.json')
        const engineProcess = createConfigStore({ filePath })
        const mainProcess = createConfigStore({ filePath })

        engineProcess.set('appearance.theme', 'dark')
        await engineProcess.flush()
        mainProcess.set('network.proxyMode', 'none')
        await mainProcess.flush()

        const disk = readConfigFile(filePath)
        expect(disk.settings.theme).toBe('dark')
        expect(disk.settings.proxyMode).toBe('none')
        expect(readdirNames(directory).filter((name) => name.endsWith('.tmp'))).toHaveLength(0)
    })

    it('异步写盘期间又发生新变更时不会丢失最新值', async () => {
        const directory = makeDirectory()
        const filePath = join(directory, 'config.json')
        const store = createConfigStore({ filePath })

        store.set('appearance.theme', 'dark')
        const firstFlush = store.flush()
        store.set('appearance.theme', 'light')
        await firstFlush
        await store.flush()

        expect(readConfigFile(filePath).settings.theme).toBe('light')
    })

    it('去抖到期后自动异步落盘', async () => {
        const directory = makeDirectory()
        const filePath = join(directory, 'config.json')
        const store = createConfigStore({ filePath })

        store.set('appearance.theme', 'dark')
        let persisted: string | undefined
        for (let attempt = 0; attempt < 50; attempt += 1) {
            await new Promise((resolveDelay) => setTimeout(resolveDelay, 10))
            if (!readdirNames(directory).includes('config.json')) {
                continue
            }
            persisted = readConfigFile(filePath).settings.theme
            break
        }
        expect(persisted).toBe('dark')
    })
})

/**
 * 列出目录下的文件名。
 *
 * @param directory 目录路径
 * @returns 文件名列表
 */
function readdirNames(directory: string): string[] {
    return readdirSync(directory)
}
