import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AppError, type Settings } from '../../../../../src/renderer/contracts'
import { normalizePixivProxySettings } from '../../../../../src/main/engine/data/settings/pixiv-proxy.ts'
import {
    defaultSettings,
    invalidateSettingsCache,
    loadSettings,
    saveSettings,
} from '../../../../../src/main/engine/data/settings/settings.ts'

/** 测试数据目录。 */
let dataDir: string | undefined

/**
 * 创建临时数据目录。
 *
 * @returns 目录路径
 */
function createWorkDir(): string {
    dataDir = mkdtempSync(join(tmpdir(), 'picturex-pixiv-proxy-'))
    return dataDir
}

/**
 * 构造一份设置。
 *
 * @param overrides 覆盖字段
 * @returns 设置对象
 */
function makeSettings(overrides: Partial<Settings> = {}): Settings {
    return { ...defaultSettings, ...overrides }
}

afterEach(() => {
    if (dataDir) {
        invalidateSettingsCache(dataDir)
        rmSync(dataDir, { recursive: true, force: true })
        dataDir = undefined
    }
})

describe('Pixiv 与代理联动', () => {
    it('Pixiv 走代理时强制打开 Pixiv 模块，作用范围保持按模块', () => {
        const result = normalizePixivProxySettings(
            makeSettings({
                pixivConnection: 'proxy',
                proxyScope: 'modules',
                proxyModules: { models: true, pixiv: false, ai: true, updates: true },
            }),
        )
        expect(result.proxyModules.pixiv).toBe(true)
        expect(result.proxyScope).toBe('modules')
    })

    it('Pixiv 走代理且作用范围为全部时保持不变', () => {
        const source = makeSettings({
            pixivConnection: 'proxy',
            proxyScope: 'all',
            proxyModules: { models: true, pixiv: true, ai: true, updates: true },
        })
        const result = normalizePixivProxySettings(source)
        expect(result).toEqual(source)
    })

    it('直连与增强连接都收敛为按模块并关闭 Pixiv 模块', () => {
        for (const connection of ['direct', 'enhanced'] as const) {
            const result = normalizePixivProxySettings(
                makeSettings({
                    pixivConnection: connection,
                    proxyScope: 'all',
                    proxyModules: { models: true, pixiv: true, ai: true, updates: true },
                }),
            )
            expect(result.proxyScope).toBe('modules')
            expect(result.proxyModules.pixiv).toBe(false)
            // 其它模块不受影响。
            expect(result.proxyModules.models).toBe(true)
        }
    })

    it('代理关闭却要求 Pixiv 走代理时拒绝保存并给出明确错误', () => {
        expect(() =>
            normalizePixivProxySettings(
                makeSettings({ pixivConnection: 'proxy', proxyMode: 'none' }),
            ),
        ).toThrow(AppError)
        try {
            normalizePixivProxySettings(
                makeSettings({ pixivConnection: 'proxy', proxyMode: 'none' }),
            )
        } catch (error) {
            expect((error as AppError).code).toBe('CONFLICT')
            expect((error as AppError).message).toContain('网络代理')
        }
    })

    it('保存设置时把归一化结果落盘', () => {
        const dir = createWorkDir()
        saveSettings(
            dir,
            makeSettings({
                pixivConnection: 'direct',
                proxyScope: 'all',
                proxyModules: { models: true, pixiv: true, ai: true, updates: true },
            }),
        )
        invalidateSettingsCache(dir)
        const saved = loadSettings(dir)
        expect(saved.proxyScope).toBe('modules')
        expect(saved.proxyModules.pixiv).toBe(false)
        // 落盘的 JSON 与读回结果一致：不存在只在内存里改写的假象。
        const file = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')) as {
            network: { proxyModules: Record<string, boolean>; proxyScope: string }
        }
        expect(file.network.proxyModules.pixiv).toBe(false)
        expect(file.network.proxyScope).toBe('modules')
    })

    it('代理关闭与 Pixiv 走代理的冲突会阻止写入文件', () => {
        const dir = createWorkDir()
        expect(() =>
            saveSettings(dir, makeSettings({ pixivConnection: 'proxy', proxyMode: 'none' })),
        ).toThrow(AppError)
        expect(() => readFileSync(join(dir, 'config.json'), 'utf8')).toThrow()
    })
})
