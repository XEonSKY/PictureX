import { locale } from './i18n'

/**
 * 把字节数格式化为可读文本。
 *
 * 采用 1024 进制，按量级在 B / KB / MB / GB / TB 之间切换；
 * KB / MB 保留一位小数、GB / TB 保留两位，避免进度数字过长。
 *
 * @param bytes 字节数
 * @returns 带单位的可读文本
 */
export function formatBytes(bytes: number): string {
    const value = Math.max(0, bytes)
    if (value < 1024) {
        return `${String(Math.round(value))} B`
    }
    if (value < 1024 * 1024) {
        return `${(value / 1024).toFixed(1)} KB`
    }
    if (value < 1024 * 1024 * 1024) {
        return `${(value / (1024 * 1024)).toFixed(1)} MB`
    }
    if (value < 1024 ** 4) {
        return `${(value / 1024 ** 3).toFixed(2)} GB`
    }
    return `${(value / 1024 ** 4).toFixed(2)} TB`
}

/** 日期时间格式选项：与 Intl.DateTimeFormat 的对应字段同名。 */
export interface DateFormatOptions {
    /** 日期精度；省略表示不显示日期 */
    dateStyle?: 'full' | 'long' | 'medium' | 'short'
    /** 时间精度；省略表示不显示时间 */
    timeStyle?: 'full' | 'long' | 'medium' | 'short'
}

/**
 * 把毫秒时间戳格式化为当前界面语言的日期时间文本。
 *
 * 语言取应用设置（`i18n.locale`）而不是系统语言：界面切到英文时日期也要跟着变，
 * 否则同一张卡片会出现「英文文案 + 中文日期」。
 *
 * @param value 毫秒时间戳；缺失或非法时返回短横线
 * @param options 日期与时间的精度
 * @returns 本地化的日期时间文本
 */
export function formatDateTime(
    value: number | null | undefined,
    options: DateFormatOptions = { dateStyle: 'medium', timeStyle: 'short' },
): string {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        return '—'
    }
    return new Intl.DateTimeFormat(locale.value, options).format(new Date(value))
}
