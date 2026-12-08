/**
 * 引擎 utilityProcess 入口。
 *
 * 等待主进程转交 MessagePort，用 IPC 适配器把端口挂到引擎服务上；
 * 引擎本身不感知 Electron 或任何具体传输层。
 */
import { homedir } from 'node:os'
import { mainLogger } from './main/lib/logger'
import { join } from 'node:path'
import {
    createEngine,
    createEngineServer,
    createIpcTransport,
    type EngineServer,
    type IpcPortLike,
} from '@picturex/engine'
import type { EngineEvent } from '@picturex/contracts'

/** utilityProcess parentPort 结构。 */
interface ParentPortLike {
    on(event: 'message', listener: (event: { data?: unknown; ports: IpcPortLike[] }) => void): void
    postMessage(message: unknown): void
}

/** 崩溃计数窗口，单位毫秒。 */
const CRASH_WINDOW_MS = 60_000

/** 窗口内允许的未捕获异常次数，超过即判定进程不可恢复。 */
const CRASH_LIMIT = 3

const dataDir = process.env['PX_DATA_DIR'] ?? join(homedir(), '.picturex', 'data')
const parentPort = (process as unknown as { parentPort?: ParentPortLike }).parentPort

// 必须在注册崩溃处理之前校验，否则顶层抛错会被 uncaughtException 吞掉并让进程静默存活。
if (!parentPort) {
    throw new Error('engine.js 必须由 utilityProcess 启动')
}

/** 是否已进入关闭流程，保证关闭逻辑只执行一次。 */
let shuttingDown = false

/** 未捕获异常的发生时间，用于统计窗口内次数。 */
const crashTimestamps: number[] = []

/**
 * 生成带毫秒精度的 ISO 时间戳，便于与 engine.log 对齐。
 *
 * @param now 毫秒时间戳，缺省取当前时间
 * @returns ISO 时间字符串
 */
function timeStamp(now: number = Date.now()): string {
    return new Date(now).toISOString()
}

process.on('uncaughtException', (error) => {
    const now = Date.now()
    crashTimestamps.push(now)
    // 只保留窗口内的时间点，避免长驻进程统计数组无限增长。
    while (crashTimestamps.length > 0 && now - (crashTimestamps[0] ?? now) >= CRASH_WINDOW_MS) {
        crashTimestamps.shift()
    }
    const detail = error instanceof Error ? (error.stack ?? error.message) : String(error)
    mainLogger.error(
        `[engine] ${timeStamp(now)} uncaughtException（${String(crashTimestamps.length)}/${String(CRASH_LIMIT)}）`,
        detail,
    )
    if (crashTimestamps.length > CRASH_LIMIT) {
        // 连续崩溃说明进程状态已不可信，主动退出并交给主进程的退避重启接管。
        mainLogger.error(
            `[engine] ${timeStamp()} ${String(CRASH_WINDOW_MS / 1000)} 秒内未捕获异常超过 ${String(CRASH_LIMIT)} 次，判定不可恢复，退出等待重启`,
        )
        void shutdown(1)
    }
})

process.on('unhandledRejection', (reason) => {
    const detail = reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)
    mainLogger.error(`[engine] ${timeStamp()} unhandledRejection（仅记录）`, detail)
})

let server: EngineServer | null = null
let activePort: IpcPortLike | null = null
const pendingEvents: EngineEvent[] = []

/**
 * 创建引擎与引擎服务；引擎早期事件先入队，待传输层就绪后补发。
 *
 * @returns 引擎服务
 */
async function ensureServer(): Promise<EngineServer> {
    if (server) {
        return server
    }
    // 插件按需动态加载：关闭后不会进入首屏依赖图。
    const { createPixivEnginePlugin } = await import('@picturex/plugin-pixiv')
    const created = await createEngine({
        dataDir,
        events: (event) => {
            if (server) {
                server.emit(event)
            } else {
                pendingEvents.push(event)
            }
        },
        externalPlugins: [createPixivEnginePlugin()],
    })
    server = createEngineServer(created)
    return server
}

/**
 * 绑定主进程转交的端口。
 *
 * @param port 端口
 * @returns 无
 */
async function attachPort(port: IpcPortLike): Promise<void> {
    if (activePort === port) {
        return
    }
    activePort = port
    try {
        const target = await ensureServer()
        await target.use(createIpcTransport(port))
        try {
            for (const event of pendingEvents.splice(0)) {
                target.emit(event)
            }
        } catch (error) {
            mainLogger.error(`[engine] ${timeStamp()} 待发事件补发失败`, error)
        }
    } catch (error) {
        mainLogger.error(`[engine] ${timeStamp()} 端口绑定失败`, error)
        // 绑定失败时释放端口记录，主进程重新转交端口后可以再次尝试。
        if (activePort === port) {
            activePort = null
        }
    }
}

/**
 * 优雅关闭引擎：停止任务、关闭数据库后退出进程。
 *
 * 主进程在退出前会先发送 shutdown 控制消息，等待进程自行退出后再兜底强杀，
 * 避免写入过程中被直接终止导致 WAL 未落盘或数据损坏。
 * 重复调用直接返回，避免崩溃处理与主进程消息同时触发时重复关闭。
 *
 * @param code 退出码，崩溃退出传 1，正常关闭传 0
 * @returns 无
 */
async function shutdown(code = 0): Promise<void> {
    if (shuttingDown) {
        return
    }
    shuttingDown = true
    try {
        await server?.close()
    } catch (error) {
        mainLogger.error('[engine] shutdown failed', error)
    } finally {
        // 关闭失败也必须退出，否则主进程只能强杀，失去优雅关闭的机会。
        process.exit(code)
    }
}

parentPort.on('message', (event) => {
    try {
        const data = event.data as { kind?: string } | undefined
        if (data?.kind === 'shutdown') {
            void shutdown(0)
            return
        }
        const [port] = event.ports
        if (port) {
            void attachPort(port)
        }
    } catch (error) {
        // 畸形消息不应带崩进程，记录后继续等待后续消息。
        mainLogger.error(`[engine] ${timeStamp()} 控制消息处理失败`, error)
    }
})

parentPort.postMessage({ kind: 'ready', pid: process.pid })
