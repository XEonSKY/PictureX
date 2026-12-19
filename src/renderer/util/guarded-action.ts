/**
 * 带忙碌守卫的异步动作执行器。
 *
 * 确认删除、模型卸载、更新安装等「一次性确认动作」的共同形态：
 * 目标为空或正在执行时忽略，执行期间置 busy，收尾复位。
 * 各组件只提供目标读取、动作与复位回调，不再各自复制守卫样板。
 */
import type { Ref } from 'vue'

/**
 * 执行一个带忙碌守卫的异步动作。
 *
 * @typeParam T 动作目标类型
 * @param options.busy 忙碌标记（执行期间置 true）
 * @param options.target 动作目标；为 null 时忽略本次调用
 * @param options.run 实际动作
 * @param options.reset 动作收尾（无论成败）后的目标复位
 * @param options.onBusyStart 动作开始前的附加清理（如清错误）；可选
 * @returns 无
 */
export async function runGuardedAction<T>(options: {
    busy: Ref<boolean>
    target: T | null
    run: (target: T) => Promise<void>
    reset: () => void
    onBusyStart?: () => void
}): Promise<void> {
    if (options.target === null || options.busy.value) {
        return
    }
    options.busy.value = true
    options.onBusyStart?.()
    try {
        await options.run(options.target)
    } finally {
        options.busy.value = false
        options.reset()
    }
}
