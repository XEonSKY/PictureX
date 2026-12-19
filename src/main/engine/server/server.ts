import type { EngineEvent } from '../../../renderer/contracts'
import type { Engine } from '../engine'
import type { EngineRequestHandler, EngineServer, EngineTransport } from './types'

/**
 * 创建引擎服务，把请求处理与传输层解耦。
 *
 * 引擎本身只认请求信封；IPC、Fetch、Node HTTP 等适配器
 * 通过 `use()` 挂载，事件通过 `emit()` 广播。
 *
 * @param engine 引擎实例
 * @returns 引擎服务
 */
export function createEngineServer(engine: Engine): EngineServer {
    const transports = new Set<EngineTransport>()

    const handler: EngineRequestHandler = (envelope, options) => engine.handle(envelope, options)

    return {
        handler,
        async use(transport) {
            if (transports.has(transport)) {
                return
            }
            transports.add(transport)
            await transport.start(handler)
        },
        emit(event: EngineEvent) {
            for (const transport of transports) {
                try {
                    transport.send?.(event)
                } catch {
                    // 单个传输层失效（窗口关闭、端口断开）不能让事件冒泡到业务循环。
                    transports.delete(transport)
                }
            }
        },
        async close() {
            for (const transport of transports) {
                await transport.stop?.()
            }
            transports.clear()
            // 生产退出：等在途任务写库收敛后再关库（ENG-01）；测试用的同步 close() 不经过这里。
            await engine.shutdown()
        },
    }
}
