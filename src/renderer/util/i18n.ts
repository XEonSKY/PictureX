import { shallowRef } from 'vue'
import { loadLocale, localeTablesRevision, messagesOf, type AppLocale } from './locale-messages'
import { defineStore } from './store'

export type { AppLocale } from './locale-messages'
export { loadLocale } from './locale-messages'

/**
 * 默认语言包的加载 Promise。
 *
 * 入口在挂载前等待它完成，避免首帧以原始键名渲染并刷缺失告警；
 * 其它语言仍在用户首次切换时按需加载。
 */
export const initialLocaleReady = loadLocale('zh-CN')

/** 文案状态 store：当前语言、模块语言包与缺失键告警记录。 */
const i18nStore = defineStore(
    'i18n.messages',
    () => ({
        /** 当前语言。 */
        locale: shallowRef<AppLocale>('zh-CN'),
        /** 模块语言包变更序号，驱动模板重新求值。 */
        ownerMessagesRevision: shallowRef(0),
    }),
    {
        reset: (state) => {
            state.locale.value = 'zh-CN'
            ownerMessages.clear()
            warnedKeys.clear()
            state.ownerMessagesRevision.value += 1
        },
    },
)
/** 当前语言共享引用：来自 i18n.messages store，模板直接响应。 */
export const locale = i18nStore.locale
const ownerMessagesRevision = i18nStore.ownerMessagesRevision

/** 已告警过的缺失键，避免模板高频渲染时刷屏。 */
const warnedKeys = new Set<string>()

/** 模块语言包：owner → 语言 → 词条。 */
const ownerMessages = new Map<string, Record<string, Record<string, string>>>()

/**
 * 切换语言。
 *
 * @param next 目标语言
 * @returns 无
 */
export function setLocale(next: AppLocale): void {
    locale.value = next
    // 首次切到英文等未加载语言时按需拉取词条；加载完成后 revision 变化触发模板重算。
    void loadLocale(next).catch(() => undefined)
}

/**
 * 读取文案并替换参数。
 *
 * @param key 文案键
 * @param params 占位参数
 * @returns 本地化文案
 */
/**
 * 注册模块语言包。
 *
 * 同一 owner 重复注册时覆盖旧表；注销模块时宿主负责调用 `unregisterMessages`。
 *
 * @param owner 模块标识
 * @param table 语言到词条的表
 * @returns 无
 */
export function registerMessages(
    owner: string,
    table: Record<string, Readonly<Record<string, string>>>,
): void {
    ownerMessages.set(
        owner,
        Object.fromEntries(Object.entries(table).map(([lang, entries]) => [lang, { ...entries }])),
    )
    ownerMessagesRevision.value += 1
}

/**
 * 注销模块语言包。
 *
 * @param owner 模块标识
 * @returns 无
 */
export function unregisterMessages(owner: string): void {
    if (ownerMessages.delete(owner)) {
        ownerMessagesRevision.value += 1
    }
}

/**
 * 依次查询内置表与模块表。
 *
 * @param lang 语言
 * @param key 文案键
 * @returns 文案；不存在时为 undefined
 */
function lookup(lang: AppLocale, key: string): string | undefined {
    // 两个版本号都建立响应式依赖：模块词条或内置语言包任一后到，模板/computed 都会重算。
    void ownerMessagesRevision.value
    void localeTablesRevision.value
    const builtin = messagesOf(lang)?.[key]
    if (builtin !== undefined) {
        return builtin
    }
    for (const table of ownerMessages.values()) {
        const value = table[lang]?.[key]
        if (value !== undefined) {
            return value
        }
    }
    return undefined
}

/** 文案查询缓存：按语言与词条版本失效，避免每个模板节点重复查两张表。 */
let textCache = new Map<string, string>()
let textCacheEpoch = ''

/**
 * 解析文案原文（含模块表与中文兜底），带按版本失效的缓存。
 *
 * @param key 文案键
 * @returns 文案；不存在时为 undefined
 */
function resolveText(key: string): string | undefined {
    // 读取版本 ref 建立响应式依赖：语言、模块词条或内置词条任一变化都会触发调用方重算。
    const epoch = `${locale.value}|${String(ownerMessagesRevision.value)}|${String(localeTablesRevision.value)}`
    if (epoch !== textCacheEpoch) {
        textCache = new Map()
        textCacheEpoch = epoch
    }
    const cached = textCache.get(key)
    if (cached !== undefined) {
        return cached === '' ? undefined : cached
    }
    const text = lookup(locale.value, key) ?? lookup('zh-CN', key)
    textCache.set(key, text ?? '')
    return text
}

/**
 * 取当前语言的文案，并替换 `{name}` 占位符。
 *
 * 内置表未命中时依次查询已注册的模块语言包；仍缺失则回退中文表并告警一次。
 *
 * @param key 文案键
 * @param params 占位符参数
 * @returns 本地化文案；缺失时返回键名
 */
export function t(key: string, params?: Record<string, string | number>): string {
    const text = resolveText(key)
    if (text === undefined) {
        // 动态拼接的键没有类型保护，缺失时给出提示而不是静默显示键名。
        if (!warnedKeys.has(key)) {
            warnedKeys.add(key)
            console.warn(`[i18n] missing locale key: ${key}`)
        }
        return key
    }
    if (!params) {
        return text
    }
    return text.replace(/\{(\w+)\}/g, (_, name: string) => String(params[name] ?? ''))
}

/**
 * 判断某个文案键在当前语言或中文表里是否存在。
 *
 * 动态拼接的键（如键位表里的字母）查不到是正常情况，调用方需要先判断再决定兜底，
 * 不能靠「t() 返回键名」来判断，否则会刷出缺失告警。
 *
 * @param key 文案键
 * @returns 存在时为 true
 */
export function hasMessage(key: string): boolean {
    return lookup(locale.value, key) !== undefined || lookup('zh-CN', key) !== undefined
}
