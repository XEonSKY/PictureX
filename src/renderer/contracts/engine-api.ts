import type { EngineEvent } from './events'
import type { KernelRequest, KernelResponse } from './index'

/** 渲染层可用的内核 API（主进程内嵌，无连接状态机）。 */
export interface PictureXEngineApi {
    /**
     * 直接调用主进程领域命令。
     *
     * AbortSignal 不能跨 contextBridge 传递，取消由渲染层监听本地 signal 后调用 {@link cancel}。
     *
     * @typeParam T 期望的响应数据类型
     * @param request 命令请求
     * @returns 命令响应
     */
    invoke: <T = unknown>(request: KernelRequest) => Promise<KernelResponse<T>>
    /**
     * 取消进行中的请求；中止后通知主进程停掉对应的在途处理。
     *
     * @param id 请求 ID
     * @returns 无
     */
    cancel: (id: string) => void
    /**
     * 订阅内核事件。
     *
     * @param listener 事件回调
     * @returns 取消订阅函数
     */
    onEvent: (listener: (event: EngineEvent) => void) => () => void
}
