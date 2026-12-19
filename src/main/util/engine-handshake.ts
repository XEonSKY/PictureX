import type { EngineConnectionState } from '../../renderer/contracts'

/** 引擎端口交付判定输入。 */
export interface EnginePortDeliverySnapshot {
    /** 引擎连接状态。 */
    readonly engineState: EngineConnectionState
    /** 渲染层是否已请求端口。 */
    readonly requested: boolean
    /** 主窗口是否存活。 */
    readonly hasWindow: boolean
}

/**
 * 判断当前是否可以新建并向渲染层交付引擎端口。
 *
 * 只有渲染层主动请求、引擎就绪且窗口存活时才交付；
 * 其余情况保留请求，等条件满足后（引擎 ready 消息或窗口加载完成）再交付。
 *
 * @param snapshot 端口交付判定输入
 * @returns 是否应立即交付
 */
export function shouldDeliverEnginePort(snapshot: EnginePortDeliverySnapshot): boolean {
    return snapshot.requested && snapshot.hasWindow && snapshot.engineState === 'ready'
}
