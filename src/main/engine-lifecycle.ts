/**
 * 引擎生命周期与直连端口。
 *
 * 引擎是 utilityProcess 子进程：启动、就绪握手、崩溃自动重启、优雅退出，
 * 再加上每个渲染上下文各自的直连 MessagePort——这些状态机全在这里。
 * 宿主通过回调提供窗口、查看器与媒体协议，模块内部只管引擎这一侧。
 */
import {
    app,
    BrowserWindow,
    MessageChannelMain,
    utilityProcess,
    type UtilityProcess,
} from 'electron'
import { join } from 'node:path'
import type { EngineConnectionState } from '../renderer/contracts'
import { enginePortChannels } from '../renderer/contracts/window-api'
import { resolveConfigDir, resolveCredentialKey, resolveEngineDataDir } from './app-paths'
import { buildEngineEnv } from './util/engine-env'
import { shouldDeliverEnginePort } from './util/engine-handshake'
import { mainLogger } from './util/logger'
import { MainComputeHost } from './compute-host'
import type { MediaProtocolHandle } from './protocols/media'
import { isTrustedFrameUrl } from './window-security'

/** 查看器窗口控制器里引擎侧需要的部分。 */
export interface EngineLifecycleViewer {
    /** 判断窗口是否属于查看器。 */
    readonly hasWindow: (windowId: number) => boolean
    /** 补发等待中的端口。 */
    readonly flushPorts: () => void
    /** 登记等待端口的窗口。 */
    readonly queuePort: (windowId: number) => void
}

/** 引擎生命周期控制器的宿主依赖。 */
export interface EngineLifecycleHost {
    /** 媒体 URL 共享密钥。 */
    readonly mediaSecret: string
    /** 是否为开发模式（决定默认数据目录）。 */
    readonly isDevMode: boolean
    /** 取主窗口。 */
    readonly getMainWindow: () => BrowserWindow | null
    /** 取查看器窗口控制器（创建顺序在引擎控制器之后，惰性取值避免循环依赖）。 */
    readonly getViewerController: () => EngineLifecycleViewer
    /** 取媒体协议句柄。 */
    readonly getMediaProtocol: () => MediaProtocolHandle | null
    /** 应用是否正在退出。 */
    readonly isQuitting: () => boolean
}

/** 引擎生命周期控制器。 */
export interface EngineLifecycleController {
    /** 当前连接状态。 */
    readonly state: EngineConnectionState
    /** 引擎就绪时间戳（毫秒）；未就绪为 0。 */
    readonly readyAt: number
    /** 启动引擎。 */
    readonly start: (dataDir?: string) => Promise<void>
    /** 重启引擎。 */
    readonly restart: () => Promise<EngineConnectionState>
    /** 关闭引擎进程。 */
    readonly shutdown: () => Promise<void>
    /** 更新并广播引擎连接状态。 */
    readonly setState: (state: EngineConnectionState) => void
    /** 释放端口交付请求。 */
    readonly releasePort: () => void
    /** 尝试交付引擎端口。 */
    readonly deliverPort: () => void
    /** 给指定 webContents 单独开一条引擎端口。 */
    readonly deliverPortTo: (contents: Electron.WebContents) => void
    /** 处理渲染层发起的端口握手请求。 */
    readonly handlePortRequest: (event: Electron.IpcMainEvent) => void
    /** 让引擎落一次检查点。 */
    readonly checkpoint: () => void
}

/**
 * 创建引擎生命周期控制器。
 *
 * @param host 宿主依赖
 * @returns 控制器
 */
export function createEngineLifecycle(host: EngineLifecycleHost): EngineLifecycleController {
    let engineProcess: UtilityProcess | null = null
    let engineState: EngineConnectionState = 'connecting'
    let engineRestartAttempt = 0
    /**
     * 本次引擎退出是否为受控退出（重启或应用退出）：受控退出不应触发崩溃自动重启，
     * 否则 `restart` 自己再启动一次会双开引擎、遗留无人管理的孤儿进程（SEC-01）。
     */
    let engineExitExpected = false
    /** 当前引擎实例对应的主进程计算宿主（utilityProcess 池）；引擎退出时一并关闭。 */
    let computeHost: MainComputeHost | null = null
    /** 重启串行化锁：并发 `engine:restart`/迁移回退若各跑一遍 shutdown+start，会短暂双开 app.db 写入者。 */
    let restartInFlight: Promise<EngineConnectionState> | null = null
    /** 连续重启上限：超过后停止自动重启，避免坏数据或缺失运行库导致无限崩溃循环。 */
    const maxEngineRestartAttempt = 5
    /**
     * 引擎稳定运行窗口：连续运行超过这个时间才算「启动成功」，崩溃计数才清零。
     *
     * 只按 ready 事件清零会让「启动成功→数秒后崩溃」的循环永远触发不了熔断。
     */
    const engineStableWindowMs = 60_000
    /** 引擎就绪时间戳；未就绪为 0。 */
    let engineReadyAt = 0
    /** 渲染层是否已请求引擎端口；引擎未就绪时保留，就绪后交付。 */
    let enginePortRequested = false

    /**
     * 更新并广播引擎连接状态。
     *
     * @param state 新状态
     * @returns 无
     */
    function setEngineState(state: EngineConnectionState): void {
        engineState = state
        // 每个窗口都要知道引擎状态：查看器窗口靠这个状态触发自己的端口握手，
        // 只发给主窗口会让独立窗口永远停在 connecting，所有引擎请求必然超时。
        for (const window of BrowserWindow.getAllWindows()) {
            if (!window.isDestroyed()) {
                window.webContents.send(enginePortChannels.state, state)
            }
        }
    }

    /**
     * 释放当前端口的交付请求；引擎退出或窗口销毁后旧端口不再有响应。
     *
     * @returns 无
     */
    function releaseEnginePort(): void {
        enginePortRequested = false
    }

    /**
     * 按渲染层请求新建并交付引擎端口。
     *
     * 每次页面加载都是新的渲染上下文，旧 MessagePort 已随页面销毁，
     * 因此必须重新握手；条件不满足时保留请求，等引擎就绪或窗口加载完成后再交付。
     *
     * @returns 无
     */
    function deliverEnginePort(): void {
        const window = host.getMainWindow()
        const child = engineProcess
        const snapshot = {
            engineState,
            requested: enginePortRequested,
            hasWindow: Boolean(window && !window.isDestroyed()),
        }
        if (!shouldDeliverEnginePort(snapshot) || !window || !child) {
            return
        }
        enginePortRequested = false
        deliverEnginePortTo(window.webContents)
        host.getViewerController().flushPorts()
    }

    /**
     * 给某个 webContents 单独开一条引擎端口。
     *
     * 每个渲染上下文各自持有一条 MessagePort：主窗口与每个查看器窗口互不影响，
     * 引擎侧是同一个进程、多个 transport，因此数据仍然只有一份。
     *
     * @param contents 目标 webContents
     * @returns 无
     */
    function deliverEnginePortTo(contents: Electron.WebContents): void {
        const child = engineProcess
        if (!child || contents.isDestroyed()) {
            return
        }
        const channel = new MessageChannelMain()
        child.postMessage({ kind: 'port' }, [channel.port2])
        contents.postMessage(enginePortChannels.deliver, null, [channel.port1])
    }

    /**
     * 处理渲染层发起的端口握手请求。
     *
     * 只接受主窗口发出的请求，避免其他 webContents 抢占引擎端口。
     *
     * @param event IPC 事件
     * @returns 无
     */
    function handleEnginePortRequest(event: Electron.IpcMainEvent): void {
        const frame = event.senderFrame
        if (!frame || frame !== event.sender.mainFrame || !isTrustedFrameUrl(frame.url)) {
            return
        }
        if (event.sender === host.getMainWindow()?.webContents) {
            enginePortRequested = true
            deliverEnginePort()
            return
        }
        // 查看器窗口同样需要直连引擎（关联外部文件、标签、收藏都走引擎路由），
        // 每个窗口各拿一条独立端口；引擎未就绪时排队，就绪后补发。
        const viewer = host.getViewerController()
        const sender = BrowserWindow.fromWebContents(event.sender)
        if (!sender || !viewer.hasWindow(sender.id)) {
            return
        }
        if (engineState === 'ready') {
            deliverEnginePortTo(event.sender)
            return
        }
        viewer.queuePort(sender.id)
    }

    /**
     * 启动引擎 utilityProcess，并在就绪握手后建立直连通道。
     *
     * @param dataDir 显式数据目录，缺省按数据目录指针解析
     * @returns 无
     */
    async function startEngine(dataDir?: string): Promise<void> {
        const resolvedDataDir = dataDir ?? resolveEngineDataDir(host.isDevMode)
        const credentialKey = await resolveCredentialKey(resolvedDataDir)
        const child = utilityProcess.fork(join(__dirname, 'engine.js'), [], {
            env: buildEngineEnv(process.env, {
                PX_DATA_DIR: resolvedDataDir,
                PX_CONFIG_DIR: resolveConfigDir(),
                // 引擎的系统信息与关于页读取该版本号，必须与 application 版本完全一致。
                PX_APP_VERSION: app.getVersion(),
                PX_MEDIA_SECRET: host.mediaSecret,
                // 打包版把环境标记为 production：引擎据此关闭逐条响应契约校验，省掉每页几百条的 Zod 解析。
                ...(app.isPackaged ? { NODE_ENV: 'production' } : {}),
                ...(credentialKey ? { PX_CREDENTIAL_KEY: credentialKey } : {}),
            }),
            stdio: 'pipe',
        })
        engineProcess = child
        // 引擎侧计算池把哈希/分析任务经 parentPort 发给主进程，由主进程 utilityProcess 执行。
        const currentHost = new MainComputeHost({
            post: (message) => {
                if (engineProcess === child) {
                    try {
                        child.postMessage(message)
                    } catch {
                        // 引擎进程已退出：结果无处可送。
                    }
                }
            },
        })
        computeHost = currentHost
        child.stdout?.on('data', (chunk: Buffer) => {
            process.stdout.write(`[engine] ${chunk.toString()}`)
        })
        child.stderr?.on('data', (chunk: Buffer) => {
            process.stderr.write(`[engine] ${chunk.toString()}`)
        })

        child.on('message', (message: { kind?: string }) => {
            // 只处理当前活跃实例的消息；被替换掉的旧实例（重启期）的迟到消息一律忽略。
            if (engineProcess !== child) {
                return
            }
            if (
                message.kind === 'compute-run' ||
                message.kind === 'compute-cancel' ||
                message.kind === 'compute-close'
            ) {
                currentHost.handleMessage(message)
                return
            }
            if (message.kind !== 'ready') {
                return
            }
            // 就绪不代表成功：只有稳定运行超过窗口才清零崩溃计数，否则继续累加。
            engineReadyAt = Date.now()
            setEngineState('ready')
            // 媒体协议使用独立控制通道，不占用渲染层直连端口。
            host.getMediaProtocol()?.attachEngine(child)
            // 渲染层可能先于引擎就绪发出请求，就绪后补交付。
            deliverEnginePort()
            host.getViewerController().flushPorts()
        })

        child.on('exit', (code) => {
            // 已被新实例替换的旧进程退出：其生命周期由触发方（重启）负责，这里不改动共享状态、不重启。
            if (engineProcess !== child) {
                return
            }
            engineProcess = null
            currentHost.close()
            if (computeHost === currentHost) {
                computeHost = null
            }
            host.getMediaProtocol()?.detachEngine()
            releaseEnginePort()
            if (host.isQuitting()) {
                return
            }
            // 受控退出（重启/迁移回退）不应被当作崩溃，否则会与 restartEngine 自己的启动叠加成双开。
            if (engineExitExpected) {
                engineExitExpected = false
                return
            }
            mainLogger.warn(`[engine] utilityProcess exited code=${String(code ?? 'null')}`)
            // 只记一次：退出后 ready 时间戳失效，下一次崩溃不再误判为「稳定过」。
            const exitedAt = Date.now()
            const ranStably = engineReadyAt > 0 && exitedAt - engineReadyAt >= engineStableWindowMs
            engineReadyAt = 0
            // 稳定运行过就重新计数，短命崩溃继续累加，直到触发熔断。
            if (ranStably) {
                engineRestartAttempt = 0
            }
            engineRestartAttempt += 1
            if (engineRestartAttempt > maxEngineRestartAttempt) {
                // 连续启动失败通常意味着数据损坏或运行库缺失，继续重启只会刷屏并拖慢整机。
                mainLogger.error(
                    `[engine] 连续启动失败 ${String(engineRestartAttempt)} 次，已停止自动重启，请查看日志后重启应用`,
                )
                setEngineState('unavailable')
                return
            }
            setEngineState('restarting')
            const delay = Math.min(500 * engineRestartAttempt, 5000)
            setTimeout(() => {
                // 仅在仍无活跃引擎、未在受控重启中、且未退出时才自动重启，避免与 restartEngine 叠加双开。
                if (!host.isQuitting() && engineProcess === null && restartInFlight === null) {
                    void startEngine()
                }
            }, delay)
        })
    }

    /**
     * 重启引擎并重置连续失败熔断计数。
     *
     * @returns 重启完成后的连接状态
     */
    async function restartEngine(): Promise<EngineConnectionState> {
        // 并发重启合并为同一次，杜绝两次 shutdown+start 交叠造成短暂双开 app.db 写入者。
        if (restartInFlight) {
            return restartInFlight
        }
        const task = (async () => {
            engineRestartAttempt = 0
            await shutdownEngine()
            setEngineState('connecting')
            await startEngine()
            return engineState
        })()
        restartInFlight = task
        try {
            return await task
        } finally {
            restartInFlight = null
        }
    }

    /**
     * 关闭引擎进程：先请求优雅退出，超时后再兜底强杀。
     *
     * 引擎收到 shutdown 后自行停止任务、关闭数据库并退出；
     * 3 秒内未退出才强杀，避免退出卡死。
     *
     * @returns 无
     */
    async function shutdownEngine(): Promise<void> {
        const child = engineProcess
        if (!child) {
            return
        }
        // 标记受控退出，避免下面的 exit 事件被 startEngine 的崩溃回调当作异常而再排一次自动重启。
        engineExitExpected = true
        await new Promise<void>((resolveShutdown) => {
            const timer = setTimeout(() => {
                resolveShutdown()
            }, 3000)
            child.once('exit', () => {
                clearTimeout(timer)
                resolveShutdown()
            })
            try {
                child.postMessage({ kind: 'shutdown' })
            } catch {
                clearTimeout(timer)
                resolveShutdown()
            }
        })
        // 兜底强杀未优雅退出的进程；对已退出进程 kill() 为无害空操作。
        child.kill()
        engineProcess = null
        computeHost?.close()
        computeHost = null
        host.getMediaProtocol()?.detachEngine()
        releaseEnginePort()
        // 无论退出事件先于还是晚于此处，都确定复位，避免标志卡在 true 吞掉下一次真实崩溃重启。
        engineExitExpected = false
    }

    return {
        get state() {
            return engineState
        },
        get readyAt() {
            return engineReadyAt
        },
        start: startEngine,
        restart: restartEngine,
        shutdown: shutdownEngine,
        setState: setEngineState,
        releasePort: releaseEnginePort,
        deliverPort: deliverEnginePort,
        deliverPortTo: deliverEnginePortTo,
        handlePortRequest: handleEnginePortRequest,
        checkpoint: () => {
            engineProcess?.postMessage({ kind: 'checkpoint' })
        },
    }
}
