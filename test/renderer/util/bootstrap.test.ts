import { describe, expect, it, vi } from 'vitest'
import { startRendererBootstrap } from '../../../src/renderer/util/bootstrap'

/**
 * 创建可手动结算的 Promise。
 *
 * @returns promise 与结算函数
 */
function deferred<T>(): {
    promise: Promise<T>
    resolve: (value: T) => void
    reject: (reason?: unknown) => void
} {
    let resolve!: (value: T) => void
    let reject!: (reason?: unknown) => void
    const promise = new Promise<T>((res, rej) => {
        resolve = res
        reject = rej
    })
    return { promise, resolve, reject }
}

/** 测试用的设置形状。 */
interface FakeSettings {
    language: 'zh-CN' | 'en-US'
    theme: string
}

describe('渲染层并行引导', () => {
    it('语言包与设置读取同时开始，不等待语言包后才读设置', async () => {
        const locale = deferred<void>()
        const settings = deferred<FakeSettings>()
        const readSettings = vi.fn(() => settings.promise)
        const stages: string[] = []
        const handle = startRendererBootstrap<FakeSettings>({
            initialLocale: locale.promise,
            loadLocale: () => Promise.resolve(),
            readSettings,
            fallbackSettings: { language: 'zh-CN', theme: 'system' },
            languageOf: (value) => value.language,
            mark: (stage) => stages.push(stage),
        })

        // 微任务后两个任务都已发起：读设置不依赖语言包完成。
        await Promise.resolve()
        expect(readSettings).toHaveBeenCalledTimes(1)

        locale.resolve()
        settings.resolve({ language: 'en-US', theme: 'dark' })
        const outcome = await handle.ready
        expect(outcome).toEqual({
            settings: { language: 'en-US', theme: 'dark' },
            settingsLoaded: true,
        })
        expect(stages).toContain('locale.initial.ready')
        expect(stages).toContain('settings.ready')
        expect(stages).toContain('locale.settings.ready')
        expect(stages.indexOf('locale.settings.ready')).toBeGreaterThan(
            stages.indexOf('settings.ready'),
        )
    })

    it('就绪前加载设置里的语言包，避免首帧先闪默认语言', async () => {
        const extraLocale = deferred<void>()
        const loadLocale = vi.fn((locale: 'zh-CN' | 'en-US') =>
            locale === 'en-US' ? extraLocale.promise : Promise.resolve(),
        )
        const handle = startRendererBootstrap<FakeSettings>({
            initialLocale: Promise.resolve(),
            loadLocale,
            readSettings: () => Promise.resolve({ language: 'en-US', theme: 'light' }),
            fallbackSettings: { language: 'zh-CN', theme: 'system' },
            languageOf: (value) => value.language,
        })
        let settled = false
        void handle.ready.then(() => {
            settled = true
        })
        for (let turn = 0; turn < 10 && loadLocale.mock.calls.length === 0; turn += 1) {
            await Promise.resolve()
        }
        expect(loadLocale).toHaveBeenCalledWith('en-US')
        expect(settled).toBe(false)
        extraLocale.resolve()
        const outcome = await handle.ready
        expect(outcome.settings.theme).toBe('light')
        expect(settled).toBe(true)
    })

    it('设置读取失败回落默认值且不阻塞外壳', async () => {
        const handle = startRendererBootstrap<FakeSettings>({
            initialLocale: Promise.resolve(),
            loadLocale: () => Promise.resolve(),
            readSettings: () => Promise.reject(new Error('engine unavailable')),
            fallbackSettings: { language: 'zh-CN', theme: 'system' },
            languageOf: (value) => value.language,
        })
        const outcome = await handle.ready
        expect(outcome).toEqual({
            settings: { language: 'zh-CN', theme: 'system' },
            settingsLoaded: false,
        })
    })

    it('初始语言包失败不阻塞（保留键名兜底）', async () => {
        const handle = startRendererBootstrap<FakeSettings>({
            initialLocale: Promise.reject(new Error('chunk failed')),
            loadLocale: () => Promise.resolve(),
            readSettings: () => Promise.resolve({ language: 'zh-CN', theme: 'dark' }),
            fallbackSettings: { language: 'zh-CN', theme: 'system' },
            languageOf: (value) => value.language,
        })
        const outcome = await handle.ready
        expect(outcome.settingsLoaded).toBe(true)
        expect(outcome.settings.theme).toBe('dark')
    })
})
