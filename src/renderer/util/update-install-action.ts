/**
 * 更新安装动作的组合式封装。
 *
 * UpdatePanel 与 UpdateReadyDialog 共用同一守卫形态：忙碌标记 + 错误提示。
 * 这里统一为单个组合式函数，两个入口各自持自己的状态实例。
 */
import type { Ref } from 'vue'
import { runGuardedAction } from './guarded-action'
import { installVerifiedUpdate } from './install-update'

/**
 * 创建更新安装动作。
 *
 * @param options.busy 安装中标记
 * @param options.error 错误提示引用
 * @returns 安装动作；绑定当前组件状态
 */
export function useUpdateInstallAction(options: {
    busy: Ref<boolean>
    error: Ref<string | null>
}): () => Promise<void> {
    return () =>
        runGuardedAction({
            busy: options.busy,
            target: true,
            onBusyStart: () => {
                options.error.value = null
            },
            run: () =>
                installVerifiedUpdate((message) => {
                    options.error.value = message
                }),
            reset: () => undefined,
        })
}
