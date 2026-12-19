import type { EngineConnectionState } from '../../renderer/contracts'

/** 引擎端口握手状态快照。 */
export interface EnginePortHandshakeSnapshot {
    /** 当前引擎连接状态。 */
    readonly state: EngineConnectionState
    /** 是否已持有可用的引擎端口。 */
    readonly hasPort: boolean
    /** 是否已有尚未交付的端口请求。 */
    readonly requested: boolean
}

/**
 * 判断是否需要向主进程重新请求引擎端口。
 *
 * 端口只在引擎就绪时可用；页面加载后、引擎重启恢复后都需要重新握手，
 * 同时避免在已有请求在途时重复发送。
 *
 * @param snapshot 当前握手状态
 * @returns 是否需要发起请求
 */
export function shouldRequestEnginePort(snapshot: EnginePortHandshakeSnapshot): boolean {
    return snapshot.state === 'ready' && !snapshot.hasPort && !snapshot.requested
}

/**
 * 判断端口是否已随引擎失效、需要释放。
 *
 * @param state 引擎连接状态
 * @returns 是否应释放当前端口
 */
export function shouldDropEnginePort(state: EngineConnectionState): boolean {
    return state === 'restarting' || state === 'unavailable'
}
