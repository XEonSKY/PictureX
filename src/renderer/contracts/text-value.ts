/**
 * 上游未知值的文本化。
 *
 * 上游字段是 `unknown`：直接 `String()` 会把对象变成 "[object Object]"，
 * 文本字段因此只接受字符串与有限数字，其它类型一律按空串处理。
 */

/**
 * 把上游的未知值转成文本。
 *
 * @param value 上游原始值
 * @returns 字符串或有限数字的文本；其它类型返回空串
 */
export function textValue(value: unknown): string {
    if (typeof value === 'string') {
        return value
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
        return String(value)
    }
    return ''
}
