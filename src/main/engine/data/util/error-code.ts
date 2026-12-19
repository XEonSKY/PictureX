/**
 * 读取错误的系统错误码。
 *
 * 只把字符串 `code` 当作系统错误码；业务异常通常没有该字段。
 *
 * @param error 捕获到的异常
 * @returns 错误码；不是系统错误时返回 undefined
 */
export function readErrorCode(error: unknown): string | undefined {
    if (typeof error !== 'object' || error === null) {
        return undefined
    }
    const code = (error as { readonly code?: unknown }).code
    return typeof code === 'string' ? code : undefined
}
