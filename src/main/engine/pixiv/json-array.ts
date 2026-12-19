/**
 * 解析存储为 JSON 数组的字符串字段。
 *
 * 非法 JSON、非数组或元素非字符串时按空数组处理，避免一条坏数据阻断整批同步。
 *
 * @param raw JSON 文本，允许为 null
 * @returns 字符串数组
 */
export function parseJsonStringArray(raw: string | null): string[] {
    if (raw === null || raw.length === 0) {
        return []
    }
    try {
        const value: unknown = JSON.parse(raw)
        return Array.isArray(value)
            ? value.filter((item): item is string => typeof item === 'string')
            : []
    } catch {
        return []
    }
}
