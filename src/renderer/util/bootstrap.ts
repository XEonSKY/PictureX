import type { Settings } from '../contracts'
import { defaultSettings } from '../contracts/defaults'
import { markBoot } from './boot-timing'
import { getSettings } from './engine'
import { initialLocaleReady, loadLocale, type AppLocale } from './i18n'

/** 启动编排所需的外部任务；全部可注入以便单测覆盖先后关系。 */
export interface RendererBootstrapTasks<T> {
    /** 初始语言包加载 Promise（默认语言），模块加载时即已启动 */
    readonly initialLocale: Promise<unknown>
    /** 按需加载指定语言包 */
    readonly loadLocale: (locale: AppLocale) => Promise<unknown>
    /** 读取持久化设置 */
    readonly readSettings: () => Promise<T>
    /** 设置读取失败时的默认值 */
    readonly fallbackSettings: T
    /** 从设置中取语言 */
    readonly languageOf: (settings: T) => AppLocale
    /** 可选阶段打点 */
    readonly mark?: (stage: string) => void
}

/** 启动结果。 */
export interface RendererBootstrapOutcome<T> {
    /** 最终用于首帧的设置；读取失败时为默认值 */
    readonly settings: T
    /** 设置是否真的从主进程读到 */
    readonly settingsLoaded: boolean
}

/** 启动编排句柄。 */
export interface RendererBootstrap<T> {
    /**
     * 外壳可替换为真实界面并允许视图取数的时刻。
     *
     * 并行等待「初始语言包」与「设置读取 + 设置语言包」；任何一侧失败都不阻塞，
     * 设置失败回落默认值、语言包失败保留键名，避免启动卡死。
     */
    readonly ready: Promise<RendererBootstrapOutcome<T>>
}

/**
 * 并行启动渲染层引导任务。
 *
 * 语言包与设置读取同时发起，互不串行；设置返回后再加载设置里的语言，
 * 保证首帧外壳直接使用正确语言与主题，而不是先渲染默认语言再切换。
 *
 * @param tasks 可注入的引导任务
 * @returns 引导句柄
 */
export function startRendererBootstrap<T>(tasks: RendererBootstrapTasks<T>): RendererBootstrap<T> {
    const mark = tasks.mark ?? ((): void => undefined)
    mark('bootstrap.start')

    const initialLocale = Promise.resolve(tasks.initialLocale)
        .then(() => {
            mark('locale.initial.ready')
        })
        .catch(() => {
            mark('locale.initial.failed')
        })

    const settingsTask: Promise<RendererBootstrapOutcome<T>> = Promise.resolve()
        .then(() => tasks.readSettings())
        .then((settings) => {
            mark('settings.ready')
            return { settings, settingsLoaded: true }
        })
        .catch(() => {
            mark('settings.failed')
            return { settings: tasks.fallbackSettings, settingsLoaded: false }
        })

    const ready = Promise.all([initialLocale, settingsTask]).then(async ([, outcome]) => {
        try {
            await tasks.loadLocale(tasks.languageOf(outcome.settings))
            mark('locale.settings.ready')
        } catch {
            mark('locale.settings.failed')
        }
        mark('bootstrap.ready')
        return outcome
    })

    return { ready }
}

/** 当前进程的引导句柄；重复调用复用同一组进行中的任务。 */
let activeBootstrap: RendererBootstrap<Settings> | null = null

/**
 * 启动（或取得）渲染层引导。
 *
 * 在创建 Vue 应用前调用可让设置 IPC 与语言包 chunk 同时开始加载。
 *
 * @returns 引导句柄
 */
export function beginRendererBootstrap(): RendererBootstrap<Settings> {
    if (activeBootstrap !== null) {
        return activeBootstrap
    }
    activeBootstrap = startRendererBootstrap<Settings>({
        initialLocale: initialLocaleReady,
        loadLocale,
        readSettings: () => getSettings(),
        fallbackSettings: defaultSettings,
        languageOf: (settings) => settings.language,
        mark: markBoot,
    })
    return activeBootstrap
}
