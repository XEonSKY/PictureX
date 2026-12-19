import type { EngineEvent, RequestEnvelope, ResponseEnvelope } from '../../../renderer/contracts'

/** 引擎请求处理函数：输入请求信封，输出响应信封。 */
export type EngineRequestHandler = (
    envelope: RequestEnvelope,
    options?: { signal?: AbortSignal },
) => Promise<ResponseEnvelope<unknown>>

/**
 * 引擎传输适配器。
 *
 * 适配器只负责搬运信封与事件，不包含业务逻辑；
 * IPC、WinterTC Fetch、任意 Web 框架都以同一契约接入。
 */
export interface EngineTransport {
    /** 适配器名称，用于诊断。 */
    readonly name: string
    /**
     * 启动适配器并托管请求处理。
     *
     * @param handler 引擎请求处理函数
     * @returns 无
     */
    start(handler: EngineRequestHandler): void | Promise<void>
    /**
     * 向对端推送引擎事件。
     *
     * @param event 引擎事件
     * @returns 无
     */
    send?(event: EngineEvent): void
    /**
     * 停止适配器并释放资源。
     *
     * @returns 无
     */
    stop?(): void | Promise<void>
}

/** 引擎服务：把引擎与多个传输适配器组合起来。 */
export interface EngineServer {
    /** 请求处理函数，可直接交给任意传输层使用。 */
    readonly handler: EngineRequestHandler
    /**
     * 挂载一个传输适配器。
     *
     * @param transport 传输适配器
     * @returns 无
     */
    use(transport: EngineTransport): Promise<void>
    /**
     * 广播事件到所有已挂载适配器。
     *
     * @param event 引擎事件
     * @returns 无
     */
    emit(event: EngineEvent): void
    /**
     * 停止全部适配器并关闭引擎。
     *
     * @returns 无
     */
    close(): Promise<void>
}
