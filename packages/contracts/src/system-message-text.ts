import { z } from 'zod'

/**
 * 系统消息的结构化文案。
 *
 * 消息由引擎写入、渲染层展示，引擎不该在写库时就把中文定死；但给消息表加列
 * 会触发结构指纹变更、把老库整体备份重建。这里用带标记的 JSON 文本承载
 * 「文案键 + 参数」，旧消息是普通文本、原样展示，新消息按当前语言翻译。
 */

/** 结构化文案的标记前缀；普通文本不会以它开头。 */
export const systemMessageTextMarker = '[[px:'

/** 结构化文案载荷。 */
export const systemMessageTextPayloadSchema = z.object({
    /** 文案键 */
    key: z.string().min(1).max(120),
    /** 插值参数；值也可以是另一个文案键，由渲染层递归翻译 */
    params: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
})

/** 结构化文案载荷类型。 */
export type SystemMessageTextPayload = z.output<typeof systemMessageTextPayloadSchema>

/**
 * 编码一条结构化文案。
 *
 * @param payload 文案键与参数
 * @returns 带标记的文本
 */
export function encodeSystemMessageText(payload: SystemMessageTextPayload): string {
    return `${systemMessageTextMarker}${JSON.stringify(payload)}]]`
}

/**
 * 解码结构化文案。
 *
 * 标记不完整、JSON 损坏或字段不合法时返回 null，调用方按普通文本展示。
 *
 * @param text 消息字段原文
 * @returns 载荷；不是结构化文案时返回 null
 */
export function decodeSystemMessageText(text: string): SystemMessageTextPayload | null {
    if (!text.startsWith(systemMessageTextMarker) || !text.endsWith(']]')) {
        return null
    }
    try {
        const raw: unknown = JSON.parse(text.slice(systemMessageTextMarker.length, -2))
        const parsed = systemMessageTextPayloadSchema.safeParse(raw)
        return parsed.success ? parsed.data : null
    } catch {
        return null
    }
}
