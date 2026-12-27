import { parentPort } from 'node:worker_threads'
import { AppError } from '../../renderer/contracts'
import { createQueryRuntime, executeQueryTask, type QueryExecutorRuntime } from './runtime'
import type { QueryWorkerError, QueryWorkerRequest, QueryWorkerResponse } from './protocol'

/**
 * 只读查询 worker 入口。
 *
 * 运行在 worker_threads 中：只打开只读 app.db 与相册库连接，执行列表/搜索/聚合/分组等
 * 粗粒度只读命令；不接触窗口、协议与 Electron API，也不持有跨任务业务缓存。
 * 主线程通过同一套执行函数内联兜底，保证 worker 不可用时结果一致。
 */

/** worker 内按需创建的一次运行环境。 */
let runtime: (QueryExecutorRuntime & { readonly close: () => void }) | null = null
/** 初始化失败原因：保留给后续任务统一返回，避免未处理拒绝导致 worker 静默退出。 */
let initError: QueryWorkerError | null = null

/**
 * 把异常序列化成可传回主线程的错误载荷。
 *
 * @param error 捕获的异常
 * @returns 错误载荷
 */
function serializeError(error: unknown): QueryWorkerError {
    if (error instanceof AppError) {
        return {
            code: error.code,
            message: error.message,
            ...(error.details === undefined ? {} : { details: error.details }),
        }
    }
    return {
        code: 'INTERNAL',
        message: error instanceof Error ? error.message : String(error),
    }
}

/**
 * 发送一条结果消息。
 *
 * @param message 响应
 * @returns 无
 */
function reply(message: QueryWorkerResponse): void {
    parentPort?.postMessage(message)
}

/**
 * 处理一条主线程消息。
 *
 * @param message 请求消息
 * @returns 无
 */
async function handle(message: QueryWorkerRequest): Promise<void> {
    if (message.type === 'init') {
        if (runtime === null) {
            try {
                runtime = createQueryRuntime(message.dataDir, message.mediaSecret)
                initError = null
            } catch (error) {
                initError = serializeError(error)
            }
        }
        return
    }
    if (message.type === 'close') {
        runtime?.close()
        runtime = null
        return
    }
    if (runtime === null) {
        reply({
            type: 'result',
            id: message.id,
            ok: false,
            error: initError ?? { code: 'UNAVAILABLE', message: '查询 worker 尚未初始化' },
        })
        return
    }
    try {
        const data = await executeQueryTask(runtime, message.task)
        reply({ type: 'result', id: message.id, ok: true, data })
    } catch (error) {
        reply({ type: 'result', id: message.id, ok: false, error: serializeError(error) })
    }
}

if (parentPort !== null) {
    parentPort.on('message', (message: QueryWorkerRequest) => {
        void handle(message)
    })
}
