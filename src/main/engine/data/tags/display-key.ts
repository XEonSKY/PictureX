/**
 * 标签显示名的归一化与索引键计算。
 *
 * 「按显示名找标签」原先要把 global_tags 全表取回、在 JS 里逐行做 NFKC 归一化比较，
 * 标签量涨上去就变成每建一个标签都扫一遍全表。这里把归一化结果落成索引行，
 * 让查找走索引。本模块只做纯计算、不碰数据库，数据层与标签层共用同一套归一化口径。
 */

/**
 * 归一化显示名，得到可用于索引匹配的键。
 *
 * @param value 显示名
 * @returns 归一化后的键；输入为空时返回空串
 */
export function normalizeDisplayKey(value: string): string {
    return value.normalize('NFKC').trim().toLowerCase()
}

/**
 * 解析数据库中的多语言显示名。
 *
 * @param json 存储的 JSON 文本
 * @returns 语言到显示名的映射
 */
export function parseDisplayNames(json: string): Record<string, string> {
    try {
        const parsed = JSON.parse(json) as unknown
        if (typeof parsed !== 'object' || parsed === null) {
            return {}
        }
        const result: Record<string, string> = {}
        for (const [language, value] of Object.entries(parsed as Record<string, unknown>)) {
            if (typeof value === 'string' && value.length > 0) {
                result[language] = value
            }
        }
        return result
    } catch {
        return {}
    }
}

/**
 * 计算标签的全部显示名索引键。
 *
 * 主显示名与各语言显示名都参与匹配：同一个标签在不同语言下可能被同一个显示名命中。
 *
 * @param displayName 主显示名
 * @param displayNames 各语言显示名
 * @returns 去重后的归一化键；主显示名的键在前
 */
export function normalizeDisplayKeys(
    displayName: string,
    displayNames: Record<string, string>,
): string[] {
    const keys: string[] = []
    const seen = new Set<string>()
    for (const value of [displayName, ...Object.values(displayNames)]) {
        const key = normalizeDisplayKey(value)
        if (key.length === 0 || seen.has(key)) {
            continue
        }
        seen.add(key)
        keys.push(key)
    }
    return keys
}
