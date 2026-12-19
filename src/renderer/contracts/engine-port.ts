import type { RequestEnvelope, ResponseEnvelope } from './index'
import type { EngineEvent } from './events'

/** 引擎端口请求消息。 */
export interface EnginePortRequest {
    readonly kind: 'request'
    readonly envelope: RequestEnvelope
}

/** 引擎端口响应消息。 */
export interface EnginePortResponse {
    readonly kind: 'response'
    /** 对应请求 ID */
    readonly id: string
    /** 响应信封，泛型在传输层被擦除 */
    readonly response: ResponseEnvelope<unknown>
}

/**
 * 引擎端口取消消息。
 *
 * 渲染层等待超时后发送：引擎据此中止仍在执行的请求，避免用户重试时同时跑两份。
 */
export interface EnginePortCancel {
    readonly kind: 'cancel'
    /** 要取消的请求 ID */
    readonly id: string
}

/** 引擎端口事件消息。 */
export interface EnginePortEvent {
    readonly kind: 'event'
    readonly event: EngineEvent
}

/** 引擎端口消息联合。 */
export type EnginePortMessage =
    EnginePortRequest | EnginePortResponse | EnginePortEvent | EnginePortCancel
