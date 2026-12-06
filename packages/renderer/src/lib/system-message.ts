import { decodeSystemMessageText } from '@picturex/contracts'
import { hasMessage, t } from './i18n'

/**
 * 把系统消息里的结构化文案翻成当前语言。
 *
 * 参数值本身也可能是文案键（任务类型、任务状态），逐层翻译后再插值；
 * 普通文本原样返回，老消息不受影响。
 *
 * @param text 消息字段原文
 * @returns 当前语言的文案
 */
export function localizeMessageText(text: string): string {
    const payload = decodeSystemMessageText(text)
    if (!payload || !hasMessage(payload.key)) {
        return text
    }
    const params: Record<string, string | number> = {}
    for (const [name, value] of Object.entries(payload.params ?? {})) {
        params[name] = typeof value === 'string' && hasMessage(value) ? t(value) : value
    }
    return t(payload.key, params)
}
