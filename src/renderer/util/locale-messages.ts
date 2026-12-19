/**
 * 支持的语言与语言包加载。
 *
 * 词条按语言拆成两个文件（`locale-messages.zh-CN.ts` / `locale-messages.en-US.ts`），
 * 各自成为独立 chunk：首屏只带默认中文表，英文表按需加载，
 * 两万行级的单文件既难 review，也会把双语词条全部塞进首屏包。
 */
import { shallowRef } from 'vue'

/** 支持的语言代码。 */
export type AppLocale = 'zh-CN' | 'en-US'

/**
 * 已加载语言表的版本号；每次 loadLocale 完成后自增。
 *
 * i18n 的查询函数读取它，使 setup/computed 阶段提前缓存的 raw key 在语言包异步到达后
 * 自动重新求值（否则首页快捷入口等 computed 会永久停在键名）。
 */
export const localeTablesRevision = shallowRef(0)

/** 已加载的语言包缓存。 */
const tables: Partial<Record<AppLocale, Record<string, string>>> = {}

/** 进行中的加载，避免并发重复 import。 */
const loading = new Map<AppLocale, Promise<void>>()

/**
 * 读取已加载的语言包。
 *
 * @param locale 语言
 * @returns 词条表；尚未加载时为 undefined
 */
export function messagesOf(locale: AppLocale): Record<string, string> | undefined {
    return tables[locale]
}

/**
 * 按需加载语言包；重复调用直接复用缓存与进行中的加载。
 *
 * @param locale 语言
 * @returns 加载完成后 resolve
 */
export function loadLocale(locale: AppLocale): Promise<void> {
    const existing = tables[locale]
    if (existing !== undefined) {
        return Promise.resolve()
    }
    const pending = loading.get(locale)
    if (pending !== undefined) {
        return pending
    }
    const task = (async () => {
        const table =
            locale === 'zh-CN'
                ? (await import('./locale-messages.zh-CN')).zhCN
                : (await import('./locale-messages.en-US')).enUS
        tables[locale] = table as Record<string, string>
        localeTablesRevision.value += 1
    })()
    loading.set(locale, task)
    return task
}
