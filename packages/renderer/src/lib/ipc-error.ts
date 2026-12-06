/**
 * IPC 错误文案整理。
 *
 * Electron 的 `ipcRenderer.invoke` 在处理器抛错时会把异常包成
 * `Error invoking remote method 'channel': Error: <真实信息>`，
 * 直接把 message 显示在界面上会带一长串内部前缀，用户看不懂。
 * 这里剥掉包装前缀，并去掉同一句话里的重复 `Error:`。
 */

/** 匹配 Electron 注入的调用包装前缀。 */
const wrapperPattern = /^Error invoking remote method '[^']*':\s*/

/** 匹配 message 开头重复的 Error: 前缀。 */
const errorPrefixPattern = /^(?:Error:\s*)+/

/**
 * 把任意异常整理成可直接展示的文案。
 *
 * @param error 捕获到的异常
 * @param fallback 无法提取信息时使用的兜底文案（应由调用方传入已本地化的文本）
 * @returns 单行错误文案
 */
export function describeIpcError(error: unknown, fallback: string): string {
    const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
    const stripped = raw.replace(wrapperPattern, '').replace(errorPrefixPattern, '').trim()
    return stripped.length > 0 ? stripped : fallback
}
