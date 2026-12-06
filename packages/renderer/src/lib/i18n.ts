import { shallowRef } from 'vue'
import { messages, type AppLocale } from './locale-messages'

export type { AppLocale } from './locale-messages'

/** 当前语言。 */
export const locale = shallowRef<AppLocale>('zh-CN')

/**
 * 切换语言。
 *
 * @param next 目标语言
 * @returns 无
 */
export function setLocale(next: AppLocale): void {
    locale.value = next
}

/**
 * 读取文案并替换参数。
 *
 * @param key 文案键
 * @param params 占位参数
 * @returns 本地化文案
 */
/** 已告警过的缺失键，避免模板高频渲染时刷屏。 */
const warnedKeys = new Set<string>()

/** 插件语言包：owner → 语言 → 词条。 */
const ownerMessages = new Map<string, Record<string, Record<string, string>>>()

/** 插件语言包变更序号，驱动模板重新求值。 */
const ownerMessagesRevision = shallowRef(0)

/**
 * 注册插件语言包。
 *
 * 同一 owner 重复注册时覆盖旧表；注销插件时宿主负责调用 `unregisterMessages`。
 *
 * @param owner 插件标识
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
 * 注销插件语言包。
 *
 * @param owner 插件标识
 * @returns 无
 */
export function unregisterMessages(owner: string): void {
    if (ownerMessages.delete(owner)) {
        ownerMessagesRevision.value += 1
    }
}

/**
 * 依次查询内置表与插件表。
 *
 * @param lang 语言
 * @param key 文案键
 * @returns 文案；不存在时为 undefined
 */
function lookup(lang: AppLocale, key: string): string | undefined {
    void ownerMessagesRevision.value
    const builtin = messages[lang][key]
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

/**
 * 取当前语言的文案，并替换 `{name}` 占位符。
 *
 * 内置表未命中时依次查询已注册的插件语言包；仍缺失则回退中文表并告警一次。
 *
 * @param key 文案键
 * @param params 占位符参数
 * @returns 本地化文案；缺失时返回键名
 */
export function t(key: string, params?: Record<string, string | number>): string {
    const text = lookup(locale.value, key) ?? lookup('zh-CN', key)
    if (text === undefined) {
        // 动态拼接的键没有类型保护，缺失时给出提示而不是静默显示键名。
        if (!warnedKeys.has(key)) {
            warnedKeys.add(key)
            console.warn(`[i18n] 缺少文案键：${key}`)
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
