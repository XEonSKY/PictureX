/**
 * 计算 worker 的双通道传输适配。
 *
 * 同一份 worker 入口既可能被 `node:worker_threads` 的 `new Worker()` 启动，也可能被
 * `child_process.fork`（`PX_WORKER_POOL=child`，进程级隔离原生段错）启动。前者用
 * `parentPort.postMessage/on('message')`，后者用 `process.send/on('message')`。本模块统一成同一
 * 接口，避免为两种后端各写一份入口。
 */
import { parentPort } from 'node:worker_threads'

/** Electron utilityProcess 的 parentPort 最小形状。 */
interface UtilityParentPort {
    /** 注册消息回调；事件体里取 data */
    on: (event: 'message', listener: (event: { data: unknown }) => void) => void
    /** 发送消息 */
    postMessage: (message: unknown) => void
}

/** 与 worker 后端无关的消息通道。 */
export interface WorkerTransport {
    /**
     * 注册消息回调。
     *
     * @param handler 收到一条任务消息时调用
     * @returns 无
     */
    onMessage(handler: (message: unknown) => void): void
    /**
     * 回传一条结果消息。
     *
     * @param message 结果消息
     * @returns 无
     */
    postMessage(message: unknown, transferList?: readonly ArrayBuffer[]): void
}

/**
 * 取得当前进程的传输通道。
 *
 * worker_threads 环境有 `parentPort`；child_process.fork 环境有 `process.send`。
 * 两者都不存在（误用主线程直接 import）时抛错，避免静默不响应。
 *
 * @returns 传输通道
 * @throws {Error} 既非 worker_threads 也非 child_process 启动时抛出
 */
export function createWorkerTransport(): WorkerTransport {
    const port = parentPort
    if (port) {
        return {
            onMessage: (handler) => {
                port.on('message', handler)
            },
            postMessage: (message, transferList) => {
                if (transferList && transferList.length > 0) {
                    port.postMessage(message, [...transferList])
                } else {
                    port.postMessage(message)
                }
            },
        }
    }
    // Electron utilityProcess：子进程通过 process.parentPort 收发消息，事件里取 data。
    const utilityPort = (process as unknown as { parentPort?: UtilityParentPort }).parentPort
    if (utilityPort) {
        return {
            onMessage: (handler) => {
                utilityPort.on('message', (event) => {
                    handler(event.data)
                })
            },
            postMessage: (message, _transferList) => {
                utilityPort.postMessage(message)
            },
        }
    }
    if (typeof process.send === 'function') {
        return {
            onMessage: (handler) => {
                process.on('message', handler)
            },
            postMessage: (message, _transferList) => {
                process.send?.(message)
            },
        }
    }
    throw new Error('worker 必须由 worker_threads 或 child_process.fork 启动')
}
