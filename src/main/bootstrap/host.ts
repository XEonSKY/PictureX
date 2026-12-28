/**
 * 主进程业务内核宿主（同进程）。
 *
 * 内核直接运行在主进程内：避免独立引擎进程带来的跨进程序列化、生命周期与事件延迟
 * （用户反馈的“头手分离”）。会阻塞事件循环的粗粒度只读查询由同进程 QueryPool
 * 交给 worker_threads；宿主只负责 IPC 转发、取消与事件广播。
 */
import { app, BrowserWindow, ipcMain, type IpcMainInvokeEvent } from 'electron'
import type { KernelRequest, KernelResponse } from '../../renderer/contracts'
import { kernelChannels as contractChannels } from '../../renderer/contracts/window-api'
import { createEngine, type Engine } from '../kernel'
import { resolveCredentialKey, resolveEngineDataDir } from '../app-paths'
import { mainLogger } from '../util/logger'
import { MainComputeHost } from '../compute/host'
import { flushConfigStores } from '../service/config/store'

/** 渲染层直接调用内核的 IPC 通道。 */
const kernelIpcChannels = contractChannels

/** 内核宿主依赖。 */
export interface KernelHostOptions {
    /** 媒体 URL 共享密钥。 */
    readonly mediaSecret: string
    /** 是否为开发模式（决定默认数据目录）。 */
    readonly isDevMode: boolean
}

/** 内核宿主控制器。 */
export interface KernelHostController {
    /** 内核就绪时间戳（毫秒）；未就绪为 0。 */
    readonly readyAt: number
    /** 启动内核。 */
    readonly start: (dataDir?: string) => Promise<void>
    /** 关闭内核与计算池。 */
    readonly shutdown: () => Promise<void>
    /** 主动落一次 WAL checkpoint。 */
    readonly checkpoint: () => void
    /** 处理渲染层请求。 */
    readonly invoke: (
        envelope: KernelRequest,
        options?: { signal?: AbortSignal },
    ) => Promise<KernelResponse<unknown>>
    /** 取消一个在途请求。 */
    readonly cancel: (id: string) => void
}

/**
 * 创建主进程业务内核宿主。
 *
 * @param options 宿主依赖
 * @returns 控制器
 */
export function createKernelHost(options: KernelHostOptions): KernelHostController {
    let engine: Engine | null = null
    let computeHost: MainComputeHost | null = null
    let readyAt = 0
    let startTask: Promise<void> | null = null
    let shutdownTask: Promise<void> | null = null
    let shuttingDown = false
    const inflight = new Map<string, AbortController>()
    let eventRevision = 0
    let pendingEvents: unknown[] = []
    let flushScheduled = false

    /** 把同一 tick 的事件合并到一次异步刷新，并附带单调 revision 供渲染层检测缺口。 */
    function flushEvents(): void {
        flushScheduled = false
        const batch = pendingEvents
        pendingEvents = []
        for (const item of batch) {
            const payload = item as { event?: unknown; revision?: number } | undefined
            const raw = payload && 'event' in payload ? payload.event : item
            const revision = payload?.revision ?? eventRevision
            const event =
                typeof raw === 'object' && raw !== null
                    ? { ...(raw as Record<string, unknown>), revision }
                    : raw
            for (const window of BrowserWindow.getAllWindows()) {
                if (!window.isDestroyed()) {
                    window.webContents.send(kernelIpcChannels.event, event)
                }
            }
        }
    }

    /** 广播领域事件到所有存活窗口；同一 tick 内的事件合并刷新。 */
    function broadcastEvent(event: unknown): void {
        eventRevision += 1
        pendingEvents.push({ event, revision: eventRevision })
        if (!flushScheduled) {
            flushScheduled = true
            setTimeout(flushEvents, 0)
        }
    }

    /** 创建内核实例。 */
    async function start(dataDir?: string): Promise<void> {
        if (engine) {
            return
        }
        if (startTask) {
            return startTask
        }
        // 正在关闭时先等关闭流程结束（此路径 startTask 必为空，不会与 shutdown 互等）。
        if (shuttingDown && shutdownTask) {
            await shutdownTask.catch(() => undefined)
            if (engine) {
                return
            }
            // 等关闭期间可能有另一次 start 已经接管，避免并发覆盖。
            if (startTask) {
                return startTask
            }
        }
        startTask = (async () => {
            const resolvedDataDir = dataDir ?? resolveEngineDataDir(options.isDevMode)
            const credentialKey = await resolveCredentialKey()
            // 关闭可能在等待凭据期间开始：不再创建任何实例。
            if (shuttingDown) {
                return
            }
            if (credentialKey) {
                process.env['PX_CREDENTIAL_KEY'] = credentialKey
            }
            const host = new MainComputeHost({ post: () => undefined })
            computeHost = host
            try {
                const created = await createEngine({
                    dataDir: resolvedDataDir,
                    mediaSecret: options.mediaSecret,
                    appVersion: app.getVersion(),
                    // 打包版跳过响应 Zod 校验，不依赖运行时 NODE_ENV。
                    contractCheck: !app.isPackaged || process.env['PX_CONTRACT_CHECK'] === '1',
                    // 同进程 worker_threads 只读查询层：热路径仍在主线程，重查询不阻塞窗口/托盘。
                    queryWorkers: true,
                    logger: {
                        debug: (message, meta) => mainLogger.debug(message, meta, 'kernel'),
                        info: (message, meta) => mainLogger.info(message, meta, 'kernel'),
                        warn: (message, meta) => mainLogger.warn(message, meta, 'kernel'),
                        error: (message, meta) => mainLogger.error(message, meta, 'kernel'),
                    },
                    events: broadcastEvent,
                    computePools: {
                        hash: host.createPool('hash'),
                        analyze: host.createPool('analyze'),
                    },
                })
                if (shuttingDown) {
                    // 关闭流程已开始：不把实例挂到宿主，当场释放后由 shutdown 收尾。
                    await created.shutdown().catch((error: unknown) => {
                        mainLogger.error('Kernel shutdown during concurrent start failed', error)
                    })
                    return
                }
                engine = created
                readyAt = Date.now()
            } catch (error) {
                // 启动失败必须释放计算宿主与环境凭据，否则重试会覆盖旧实例造成泄漏。
                host.close()
                if (computeHost === host) {
                    computeHost = null
                }
                delete process.env['PX_CREDENTIAL_KEY']
                throw error
            }
        })()
        try {
            await startTask
        } finally {
            startTask = null
        }
    }

    /** 关闭内核并释放计算资源。 */
    async function shutdown(): Promise<void> {
        if (shutdownTask) {
            return shutdownTask
        }
        shuttingDown = true
        shutdownTask = (async () => {
            try {
                // 等启动任务落定：避免启动在关闭之后把引擎重新赋回，或遗留未释放的实例。
                if (startTask) {
                    await startTask.catch(() => undefined)
                }
                for (const [id, controller] of inflight) {
                    controller.abort()
                    inflight.delete(id)
                }
                const current = engine
                engine = null
                if (current) {
                    try {
                        await current.shutdown()
                    } catch (error) {
                        mainLogger.error('Kernel shutdown failed', error)
                    }
                }
                const host = computeHost
                computeHost = null
                host?.close()
                flushConfigStores()
                delete process.env['PX_CREDENTIAL_KEY']
                readyAt = 0
            } finally {
                shuttingDown = false
            }
        })()
        try {
            await shutdownTask
        } finally {
            shutdownTask = null
        }
    }

    /** 处理请求并跟踪取消控制器。 */
    async function invoke(
        envelope: KernelRequest,
        invokeOptions?: { signal?: AbortSignal },
    ): Promise<KernelResponse<unknown>> {
        let current = engine
        // 窗口与引擎并行启动：首屏的数据请求在这里等待引擎就绪，而不是阻塞建窗。
        if (!current && startTask) {
            await startTask.catch(() => undefined)
            current = engine
        }
        if (!current) {
            return { ok: false, error: { code: 'UNAVAILABLE', message: '内核尚未就绪' } }
        }
        if (invokeOptions?.signal?.aborted === true) {
            return { ok: false, error: { code: 'UNAVAILABLE', message: '请求已取消' } }
        }
        const controller = new AbortController()
        // 同一请求 ID 被重复使用时先中止旧请求，避免旧 controller 脱离追踪。
        const previous = inflight.get(envelope.id)
        if (previous) {
            previous.abort()
        }
        inflight.set(envelope.id, controller)
        const onAbort = (): void => controller.abort()
        invokeOptions?.signal?.addEventListener('abort', onAbort, { once: true })
        try {
            return await current.handle(envelope, { signal: controller.signal })
        } finally {
            invokeOptions?.signal?.removeEventListener('abort', onAbort)
            if (inflight.get(envelope.id) === controller) {
                inflight.delete(envelope.id)
            }
        }
    }

    /** 取消在途请求。 */
    function cancel(id: string): void {
        const controller = inflight.get(id)
        if (controller) {
            controller.abort()
            inflight.delete(id)
        }
    }

    return {
        get readyAt() {
            return readyAt
        },
        start,
        shutdown,
        checkpoint: () => {
            engine?.checkpoint()
        },
        invoke,
        cancel,
    }
}

/**
 * 注册主进程内核 IPC。
 *
 * 校验发送方后直接调用内核；取消请求只影响对应 requestId。
 *
 * @param host 内核宿主
 * @param isTrustedSender 发送方校验函数
 * @returns 无
 */
export function registerKernelIpc(
    host: KernelHostController,
    isTrustedSender: (event: IpcMainInvokeEvent) => boolean,
): void {
    ipcMain.handle(kernelIpcChannels.invoke, async (event, payload: unknown) => {
        if (!isTrustedSender(event)) {
            throw new Error('Untrusted sender')
        }
        return host.invoke(payload as KernelRequest)
    })
    ipcMain.on(kernelIpcChannels.cancel, (event, id: unknown) => {
        if (!isTrustedSender(event as unknown as IpcMainInvokeEvent)) {
            return
        }
        if (typeof id === 'string') {
            host.cancel(id)
        }
    })
}
