/**
 * 异步工具。
 */

/**
 * 等待指定毫秒。
 *
 * 插件与导入路径需要同一份实现；各自手写 `new Promise(setTimeout)` 只会让
 * 超时语义与可测试性分叉。
 *
 * @param ms 等待时长
 * @returns 等待完成后兑现
 */
export function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
        globalThis.setTimeout(resolve, ms)
    })
}
