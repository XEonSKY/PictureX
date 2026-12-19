import type { EngineEvent } from './events'
import type { RequestEnvelope, ResponseEnvelope } from './index'

/** 引擎连接状态。 */
export type EngineConnectionState = 'connecting' | 'ready' | 'restarting' | 'unavailable'

/** 渲染层可用的引擎 API。 */
export interface PictureXEngineApi {
    /**
     * 通过 MessagePort 发送请求。
     *
     * @typeParam T 期望的响应数据类型
     * @param envelope 请求信封
     * @param options 可选的取消信号；中止后通知引擎停掉对应的在途处理
     * @returns 响应信封
     */
    invoke: <T = unknown>(
        envelope: RequestEnvelope,
        options?: { signal?: AbortSignal },
    ) => Promise<ResponseEnvelope<T>>
    /**
     * 订阅引擎事件。
     *
     * @param listener 事件回调
     * @returns 取消订阅函数
     */
    onEvent: (listener: (event: EngineEvent) => void) => () => void
    /**
     * 订阅连接状态变化。
     *
     * @param listener 状态回调
     * @returns 取消订阅函数
     */
    onState: (listener: (state: EngineConnectionState) => void) => () => void
    /**
     * 读取当前连接状态。
     *
     * @returns 连接状态
     */
    getState: () => Promise<EngineConnectionState>
    /**
     * 重启引擎进程（熔断或手动重试）。
     *
     * @returns 重启完成后的连接状态
     */
    restart: () => Promise<EngineConnectionState>
}
