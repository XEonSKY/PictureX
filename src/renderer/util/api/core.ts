import { isProxy } from 'vue'
import type { PictureXApi, KernelRequest } from '../../contracts'
import type { CommandRoute } from '../../contracts/commands'
import { describeIpcError } from '../ipc-error'

/** 引擎请求失败。 */
export class EngineRequestError extends Error {
    /** 稳定错误码 */
    readonly code: string

    /**
     * 创建请求错误。
     * @param code 错误码
     * @param message 错误说明
     */
    constructor(code: string, message: string) {
        super(message)
        this.name = 'EngineRequestError'
        this.code = code
    }
}

/**
 * 把可能来自 Vue 响应式代理的请求体转换为可结构化克隆的纯对象。
 *
 * 引擎请求走 IPC，Proxy 无法被 structuredClone；JSON 序列化同时能去掉 undefined 与
 * 响应式包装，契约里的请求体本来也只是 JSON 数据。
 *
 * @param body 原始请求体
 * @returns 纯 JSON 副本；没有请求体时返回 undefined
 */
function toCloneableBody(body: unknown): unknown {
    if (body === undefined) {
        return undefined
    }
    // 普通对象/数组直接交给 IPC 结构化克隆，无需 JSON 双重序列化；
    // 只有 Vue 响应式 Proxy（structuredClone 会直接抛错）才走 JSON 往返去壳。
    if (!isProxy(body)) {
        try {
            return structuredClone(body) as unknown
        } catch {
            // 含函数/不可克隆值时退回 JSON 口径（同时丢弃 undefined）。
        }
    }
    try {
        return JSON.parse(JSON.stringify(body)) as unknown
    } catch {
        return body
    }
}

/**
 * 构造内核命令请求。
 *
 * @param route 命令定义
 * @param params 命令参数（缺失或空值会抛出）
 * @param options 查询与请求体
 * @returns 命令请求
 */
export function createRequest<R extends CommandRoute>(
    route: R,
    params: Readonly<Record<string, string | number>> = {},
    options: { query?: Record<string, string>; body?: unknown } = {},
): KernelRequest {
    const normalized: Record<string, string> = {}
    for (const [key, value] of Object.entries(params)) {
        if (value === undefined || value === null || value === '') {
            throw new Error(`缺少命令参数：${key}`)
        }
        normalized[key] = String(value)
    }
    return {
        id: crypto.randomUUID(),
        command: route.command,
        params: normalized,
        query: options.query ?? {},
        body: toCloneableBody(options.body),
        ...(route.timeout === undefined ? {} : { timeout: route.timeout }),
    }
}

/**
 * 等待请求完成，同时在渲染层监听 AbortSignal。
 *
 * AbortSignal 不能跨 contextBridge 传递（原型方法会被剥离），所以取消信号只留在
 * 渲染层：中止时调用 bridge.engine.cancel(id) 通知引擎，并立即以 UNAVAILABLE 结束本地等待。
 *
 * @param pending 桥接返回的响应 Promise
 * @param signal 本地取消信号
 * @param cancel 通知 preload/引擎取消请求 id
 * @returns 响应信封
 */
function awaitWithAbort<T>(
    pending: Promise<T>,
    signal: AbortSignal,
    cancel: () => void,
): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const cleanup = (): void => {
            signal.removeEventListener('abort', onAbort)
        }
        const onAbort = (): void => {
            cleanup()
            try {
                cancel()
            } catch {
                // 取消失败不影响本地立即结束等待，避免界面卡在加载状态。
            }
            reject(new EngineRequestError('UNAVAILABLE', '请求已取消'))
        }
        pending.then(
            (value) => {
                cleanup()
                resolve(value)
            },
            (error: unknown) => {
                cleanup()
                reject(error)
            },
        )
        if (signal.aborted) {
            onAbort()
            return
        }
        signal.addEventListener('abort', onAbort, { once: true })
    })
}

/**
 * 发送请求并解包数据。
 * @typeParam T 数据类型
 * @param envelope 请求信封
 * @param options 可选的取消信号；中止后引擎在途处理会被停掉
 * @returns 响应数据
 * @throws {EngineRequestError} 引擎返回失败信封时抛出
 */
export async function requestData<T>(
    envelope: KernelRequest,
    options?: { signal?: AbortSignal },
): Promise<T> {
    // preload 尚未注入时（启动早期或进程重启中）直接给出稳定错误码，避免抛 TypeError。
    // 取 window 而不是 globalThis：渲染层桥接挂在 window 上，单测也按 window 打桩。
    const bridge =
        typeof window === 'undefined' ? undefined : (window as { picturex?: PictureXApi }).picturex
    if (!bridge) {
        throw new EngineRequestError('UNAVAILABLE', '引擎接口尚未就绪')
    }
    // 任何请求都不能无限等：网络/代理无响应时在渲染层主动停止等待并通知引擎取消。
    const timeoutMs = envelope.timeout === 'long' ? 120_000 : 8_000
    const timeoutController = new AbortController()
    const timeoutTimer = setTimeout(() => {
        timeoutController.abort()
    }, timeoutMs)
    const signal =
        options?.signal === undefined
            ? timeoutController.signal
            : AbortSignal.any([options.signal, timeoutController.signal])
    if (signal?.aborted === true) {
        throw new EngineRequestError('UNAVAILABLE', '请求已取消')
    }
    let response: Awaited<ReturnType<typeof bridge.engine.invoke<T>>>
    try {
        // 只传可结构化克隆的请求信封；signal 留在渲染层，取消通过 cancel(id) 单独通知。
        const pending = bridge.engine.invoke<T>(envelope)
        try {
            response = await awaitWithAbort(pending, signal, () => {
                bridge.engine.cancel(envelope.id)
            })
        } catch (caught) {
            if (timeoutController.signal.aborted && options?.signal?.aborted !== true) {
                throw new EngineRequestError('TIMEOUT', '请求超时，已停止等待')
            }
            throw caught
        }
    } catch (caught) {
        if (caught instanceof EngineRequestError) {
            throw caught
        }
        // 端口丢失、超时等传输层异常统一收敛成 EngineRequestError，调用方只需处理一种错误类型。
        const message = describeIpcError(caught, String(caught))
        throw new EngineRequestError('IPC_FAILED', message)
    } finally {
        clearTimeout(timeoutTimer)
    }
    if (!response.ok) {
        throw new EngineRequestError(response.error.code, response.error.message)
    }
    return response.data
}
