/**
 * 把日志附加字段格式化为单行文本。
 *
 * 字符串原样输出，对象与数组压成单行 JSON；超长值截断，保证一条日志只占一行。
 * 无法序列化的值退化为字符串，避免单条日志写失败。
 *
 * @param value 字段值
 * @param limit 最大长度，默认 240
 * @returns 可读文本
 */
export function formatLogValue(value: unknown, limit = 240): string {
    const text =
        typeof value === 'string'
            ? value
            : (() => {
                  try {
                      return JSON.stringify(value)
                  } catch {
                      return String(value)
                  }
              })()
    return text.length > limit ? text.slice(0, limit - 3) + '...' : text
}
