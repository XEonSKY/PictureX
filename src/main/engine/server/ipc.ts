import type { EngineEvent, EnginePortMessage, RequestEnvelope } from '../../../renderer/contracts'
import type { EngineRequestHandler, EngineTransport } from './types'

/** 同时处理的请求上限：渲染层失控时不能让引擎被无限并发压垮。 */
const maxInFlight = 64

/** 允许的请求方法。 */
const allowedMethods = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'])

/**
 * 校验请求信封的基本形状。
 *
 * 端口消息来自渲染层，被注入时可以构造任意对象；路由层只处理形状正确的信封，
 * 其余一律回一个明确的错误，而不是在深处抛 TypeError。
 *
 * @param envelope 待校验的信封
 * @returns 是否为合法信封
 */
function isValidEnvelope(envelope: unknown): envelope is RequestEnvelope {
    if (typeof envelope !== 'object' || envelope === null) {
        return false
    }
    const value = envelope as Record<string, unknown>
    return (
        typeof value['id'] === 'string' &&
        value['id'].length > 0 &&
        value['id'].length <= 128 &&
        typeof value['method'] === 'string' &&
        allowedMethods.has(value['method']) &&
        typeof value['path'] === 'string' &&
        value['path'].startsWith('/') &&
        value['path'].length <= 2048
    )
}

/** 适配器需要的最小端口能力，兼容 Node MessagePort 与 DOM MessagePort。 */
export interface IpcPortLike {
    /** Node 风格消息订阅。 */
    on?(event: 'message', listener: (event: { data: unknown }) => void): void
    /** DOM 风格消息回调。 */
    onmessage?: ((event: { data: unknown }) => void) | null
    /** 发送消息。 */
    postMessage(message: unknown): void
    /** 开始接收消息。 */
    start?(): void
    /** 关闭端口。 */
    close?(): void
}

/**
 * 创建 MessagePort 传输适配器。
 *
 * 消息格式与 `EnginePortMessage` 一致：请求进、响应与事件出。
 *
 * @param port 端口
 * @returns IPC 传输适配器
 */
export function createIpcTransport(port: IpcPortLike): EngineTransport {
    let handler: EngineRequestHandler | null = null
    /** 进行中的请求：取消消息按 ID 找到控制器。 */
    const inFlight = new Map<string, AbortController>()

    /**
     * 处理一条请求消息。
     *
     * @param request 请求消息
     * @returns 无
     */
    const respond = async (request: Extract<EnginePortMessage, { kind: 'request' }>) => {
        const { envelope } = request
        if (!isValidEnvelope(envelope)) {
            port.postMessage({
                kind: 'response',
                id:
                    typeof (envelope as { id?: unknown } | undefined)?.id === 'string'
                        ? (envelope as { id: string }).id
                        : '',
                response: {
                    ok: false,
                    error: { code: 'BAD_REQUEST', message: '请求信封格式非法' },
                },
            } satisfies EnginePortMessage)
            return
        }
        if (inFlight.size >= maxInFlight) {
            port.postMessage({
                kind: 'response',
                id: envelope.id,
                response: {
                    ok: false,
                    error: { code: 'UNAVAILABLE', message: '引擎繁忙，请稍后重试' },
                },
            } satisfies EnginePortMessage)
            return
        }
        const active = handler
        if (!active) {
            port.postMessage({
                kind: 'response',
                id: envelope.id,
                response: {
                    ok: false,
                    error: { code: 'UNAVAILABLE', message: '引擎尚未就绪' },
                },
            } satisfies EnginePortMessage)
            return
        }
        const controller = new AbortController()
        inFlight.set(envelope.id, controller)
        try {
            const response = await active(envelope, { signal: controller.signal })
            port.postMessage({
                kind: 'response',
                id: envelope.id,
                response,
            } satisfies EnginePortMessage)
        } catch (error) {
            port.postMessage({
                kind: 'response',
                id: envelope.id,
                response: {
                    ok: false,
                    error: {
                        code: 'INTERNAL',
                        message: error instanceof Error ? error.message : '引擎处理请求失败',
                    },
                },
            } satisfies EnginePortMessage)
        } finally {
            inFlight.delete(envelope.id)
        }
    }

    /**
     * 分发端口消息；非请求消息忽略。
     *
     * @param data 原始消息
     * @returns 无
     */
    const deliver = (data: unknown): void => {
        const message = data as EnginePortMessage | undefined
        if (message?.kind === 'request') {
            void respond(message)
            return
        }
        if (message?.kind === 'cancel') {
            inFlight.get(message.id)?.abort()
        }
    }

    return {
        name: 'ipc',
        start(next) {
            handler = next
            if (port.on) {
                port.on('message', (event) => deliver(event.data))
            } else {
                port.onmessage = (event) => deliver(event.data)
            }
            port.start?.()
        },
        send(event: EngineEvent) {
            port.postMessage({ kind: 'event', event } satisfies EnginePortMessage)
        },
        stop() {
            // 端口断开时中止所有在途请求，避免引擎继续为已经离开的窗口干活。
            for (const controller of inFlight.values()) {
                controller.abort()
            }
            inFlight.clear()
            port.close?.()
        },
    }
}
