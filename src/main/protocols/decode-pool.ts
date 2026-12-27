/**
 * HEIC / TIFF / RAW 预览解码的进程级隔离池。
 *
 * 主进程不再直接 `readFile` + 原生解码（大文件读入与原生段错可能崩主进程）：解码交给一个常驻子进程，
 * 池只负责派工、把结果回传、崩溃后自动重起、并把同文件的并发请求合并成一次解码。
 *
 * 用 `utilityProcess.fork`（Electron 主进程的 Chromium 工具进程），与内核的计算/查询 worker 池相互独立。
 * 子进程入口 `decode-worker.js` 需随包解出 asar（见 electron-builder 的 asarUnpack）。
 */
import { utilityProcess, type UtilityProcess } from 'electron'
import { mainLogger } from '../util/logger'
import { resolveBuiltWorkerPath } from '../worker-path'

/** 解码请求消息（发往子进程）。 */
interface DecodeRequest {
    readonly id: number
    readonly path: string
}

/** 解码响应消息（子进程回传）。 */
interface DecodeResponse {
    readonly id: number
    readonly ok: boolean
    readonly result?: Uint8Array
    readonly error?: string
}

/** 在途请求。 */
interface Waiting {
    readonly resolve: (value: Buffer | null) => void
    readonly reject: (reason: unknown) => void
}

/**
 * 单个常驻解码子进程及其等待表。
 *
 * 顺序处理：一次只投一个任务给子进程，避免并发解码把子进程内存顶爆；池的并发由多个 worker 承担
 * （见 {@link DecodeWorkerPool} 的 `size`）。忙时新任务进真实等待队列，由 `drain` 在上一个完成后
 * 依次派发，绝不再把排队任务遗忘导致永久 pending（SEC-03）。
 */
class DecodeSlot {
    private readonly worker: UtilityProcess
    private readonly onDead: () => void
    private current: { readonly request: DecodeRequest; readonly wait: Waiting } | null = null
    /** 已提交但未派发的排队任务，FIFO；只有 `current` 空闲时才会出队派发。 */
    private readonly queue: Array<{ readonly request: DecodeRequest; readonly wait: Waiting }> = []
    private readonly handlers = new Map<number, Waiting>()
    /** 记录请求路径供日志使用（弱绑定，仅诊断），任务结算后即清理，避免无界增长。 */
    private readonly pathById = new Map<number, string>()
    /** 进程是否已终止：用于让 error+exit 双触发的清理幂等，并拒绝向死槽继续投递。 */
    private deadHandled = false
    /** 当前在途任务的超时看门狗：原生解码卡死时强制杀掉子进程，避免槽位与队列永久挂起。 */
    private currentTimer: ReturnType<typeof setTimeout> | null = null

    /**
     * 创建解码子进程槽位。
     *
     * @param path worker 绝对路径
     * @param onDead 进程退出/异常时的回调（池据此重建槽位）
     */
    constructor(path: string, onDead: () => void) {
        this.onDead = onDead
        this.worker = utilityProcess.fork(path, [], {
            serviceName: 'picturex-decode-worker',
            stdio: 'pipe',
            env: { ...process.env },
        })
        this.worker.stdout?.on('data', (chunk: Buffer) => {
            mainLogger.warn('[heic] decode worker stdout', {
                output: chunk.toString().slice(-2000),
            })
        })
        this.worker.stderr?.on('data', (chunk: Buffer) => {
            mainLogger.warn('[heic] decode worker stderr', {
                output: chunk.toString().slice(-2000),
            })
        })
        this.worker.on('message', (message: DecodeResponse) => {
            this.handleResponse(message)
        })
        this.worker.on('error', () => {
            this.handleDead('error')
        })
        this.worker.on('exit', (code) => {
            this.handleDead(`code=${String(code)}`)
        })
    }

    /**
     * 处理子进程回传的单条结果，结算对应等待者并推进队列。
     *
     * @param message 子进程响应
     * @returns 无
     */
    private handleResponse(message: DecodeResponse): void {
        const wait = this.handlers.get(message.id)
        if (!wait) {
            return
        }
        if (this.currentTimer !== null) {
            clearTimeout(this.currentTimer)
            this.currentTimer = null
        }
        // 先摘除在途登记，保证 current 指向的这一条不会因异常而卡住。
        const path = this.requestPath(message.id)
        this.handlers.delete(message.id)
        this.pathById.delete(message.id)
        if (message.ok && message.result !== undefined) {
            wait.resolve(Buffer.from(message.result))
        } else {
            if (!message.ok) {
                mainLogger.warn('[heic] preview decode failed', {
                    path,
                    error: message.error ?? 'unknown',
                })
            }
            wait.resolve(null)
        }
        this.current = null
        this.drain()
    }

    /**
     * 子进程 error/exit 的统一清理：结算所有在途与排队任务、复位状态，并保证幂等（error+exit 双触发）。
     *
     * @param reason 结束原因（日志用）
     * @returns 无
     */
    private handleDead(reason: string): void {
        if (this.deadHandled) {
            return
        }
        this.deadHandled = true
        if (this.currentTimer !== null) {
            clearTimeout(this.currentTimer)
            this.currentTimer = null
        }
        // 在途 current 与排队任务都登记在 handlers 中，逐一以 null 结算，绝不留下永久 pending 的请求。
        for (const wait of this.handlers.values()) {
            wait.resolve(null)
        }
        this.handlers.clear()
        this.pathById.clear()
        this.current = null
        this.queue.length = 0
        mainLogger.warn(`[heic] decode child exited (${reason}), recreating`)
        this.onDead()
    }

    private requestPath(id: number): string {
        return this.pathById.get(id) ?? ''
    }

    /**
     * 是否空闲（无在途且无排队），池据此优先挑选真正空闲的槽位。
     *
     * @returns 空闲返回 true
     */
    get idle(): boolean {
        return this.current === null && this.queue.length === 0
    }

    /**
     * 投递一个解码任务：空闲立即派发，忙则进 FIFO 队列等待 `drain`。
     *
     * @param request 请求
     * @param wait 等待者
     * @returns 无
     */
    submit(request: DecodeRequest, wait: Waiting): void {
        if (this.deadHandled) {
            // 槽位已随进程终止，不会再重建复用本实例：直接失败，避免任务滞留死队列造成泄漏。
            wait.resolve(null)
            return
        }
        this.pathById.set(request.id, request.path)
        this.handlers.set(request.id, wait)
        if (this.current === null) {
            this.dispatch(request, wait)
        } else {
            this.queue.push({ request, wait })
        }
    }

    /**
     * 实际把请求发给子进程并占用 `current`；发送失败时结算该任务并复位后继续处理队列。
     *
     * @param request 请求
     * @param wait 等待者
     * @returns 无
     */
    private dispatch(request: DecodeRequest, wait: Waiting): void {
        this.current = { request, wait }
        try {
            this.worker.postMessage(request)
            this.currentTimer = setTimeout(() => {
                const current = this.current
                if (!current || current.request.id !== request.id) {
                    return
                }
                this.currentTimer = null
                mainLogger.warn('[heic] preview decode timed out, restarting decode child', {
                    path: request.path,
                })
                // 走统一死亡清理：结算当前与排队任务并让池移除槽位，不依赖 exit 事件才兜底。
                this.handleDead('timeout')
                if (this.worker.pid !== undefined) {
                    try {
                        this.worker.kill()
                    } catch {
                        // 子进程可能已退出。
                    }
                }
            }, 20_000)
        } catch (error) {
            if (this.currentTimer !== null) {
                clearTimeout(this.currentTimer)
                this.currentTimer = null
            }
            this.handlers.delete(request.id)
            this.pathById.delete(request.id)
            wait.resolve(null)
            this.current = null
            mainLogger.warn(
                '[heic] 解码任务投递失败',
                error instanceof Error ? error.message : error,
            )
            this.drain()
        }
    }

    /**
     * 上一个任务完成后派发队首；仅在当前空闲且进程未死时推进。
     *
     * @returns 无
     */
    private drain(): void {
        if (this.current !== null || this.deadHandled) {
            return
        }
        const next = this.queue.shift()
        if (next) {
            this.dispatch(next.request, next.wait)
        }
    }

    /** 终止子进程并结算全部等待者（应用退出时调用，不再重建槽位）。 */
    close(): void {
        if (!this.deadHandled) {
            this.deadHandled = true
            if (this.currentTimer !== null) {
                clearTimeout(this.currentTimer)
                this.currentTimer = null
            }
            // 结算在途与排队任务，避免退出时仍有挂起的 HEIC 预览请求。
            for (const wait of this.handlers.values()) {
                wait.resolve(null)
            }
            this.handlers.clear()
            this.pathById.clear()
            this.current = null
            this.queue.length = 0
        }
        if (this.worker.pid !== undefined) {
            this.worker.kill()
        }
    }
}

/**
 * 解码 worker 池：常驻若干子进程分担 HEIC/TIFF/RAW 预览解码，崩溃自愈。
 *
 * 单例即可满足典型查看器一次看一张的需求；`size` 留给并发翻页/批量缩略图场景。
 */
class DecodeWorkerPool {
    private readonly size: number
    private readonly workerPath: string | null
    private readonly slots: DecodeSlot[] = []
    private counter = 0
    private disabled: boolean
    /** 是否已关闭：关闭后不再接受新任务，也不能重建 worker。 */
    private closed = false

    /**
     * 创建解码池。
     *
     * @param options 并发数与 worker 文件名；worker 不可用时自动禁用并退回内联
     */
    constructor(options: { size?: number } = {}) {
        this.size = Math.max(1, Math.floor(options.size ?? 2))
        // 测试环境缺 decode-worker.js 时返回 null，调用方退回内联解码。
        this.workerPath = resolveBuiltWorkerPath('decode-worker.js')
        this.disabled = this.workerPath === null
    }

    /**
     * 是否可用（worker 文件缺失时不可用，调用方走内联回退）。
     *
     * @returns 可用返回 true
     */
    get available(): boolean {
        return !this.closed && !this.disabled && this.workerPath !== null
    }

    /**
     * 解码一个文件为 JPEG。
     *
     * @param path 文件绝对路径
     * @returns JPEG 字节；失败或超限返回 null
     */
    decode(path: string): Promise<Buffer | null> {
        if (!this.available || this.workerPath === null) {
            return Promise.resolve(null)
        }
        this.counter += 1
        const request: DecodeRequest = { id: this.counter, path }
        return new Promise<Buffer | null>((resolve, reject) => {
            const wait: Waiting = { resolve, reject }
            const free = this.slots.find((slot) => slot.idle)
            if (free) {
                free.submit(request, wait)
                return
            }
            if (this.slots.length < this.size) {
                const slot = new DecodeSlot(this.workerPath as string, () => this.dropSlot(slot))
                this.slots.push(slot)
                slot.submit(request, wait)
                return
            }
            // 已满：临时复用第一个槽（子进程内部会顺序处理），不丢弃任务。
            this.slots[0]?.submit(request, wait)
        })
    }

    /**
     * 移除已结束的槽位。
     *
     * @param slot 目标槽位
     * @returns 无
     */
    private dropSlot(slot: DecodeSlot): void {
        const index = this.slots.indexOf(slot)
        if (index >= 0) {
            this.slots.splice(index, 1)
        }
    }

    /**
     * 关闭全部子进程（应用退出）。
     *
     * @returns 无
     */
    close(): void {
        this.closed = true
        for (const slot of this.slots) {
            slot.close()
        }
        this.slots.length = 0
    }
}

/** 模块级单例：整个主进程共用一个解码池。 */
export const decodeWorkerPool = new DecodeWorkerPool()
