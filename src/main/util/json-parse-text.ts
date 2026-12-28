/**
 * 大体积 JSON 响应的解析：小文本直接 `JSON.parse`，超过阈值时交给一次性 worker 解析，
 * 避免几 MB 的 Pixiv 列表响应在主进程主线程上长时间占用事件循环。
 */
import { Worker } from 'node:worker_threads'

/** 超过该字节数转 worker 解析；30 条作品的列表响应通常小于 128KB。 */
const defaultThresholdBytes = 256 * 1024

/** 单次 worker 解析等待上限，避免异常输入长期占用解析进程。 */
const defaultTimeoutMs = 5_000

/** 一次性解析 worker 脚本；只依赖 Node 内置模块，避免打包后额外依赖解析。 */
const workerScript = `
const { parentPort, workerData } = require('node:worker_threads')
try {
    parentPort.postMessage({ ok: true, value: JSON.parse(workerData.text) })
} catch (error) {
    parentPort.postMessage({ ok: false, error: error instanceof Error ? error.message : String(error) })
}
`

/** JSON 解析参数。 */
export interface ParseJsonTextOptions {
    /** 走 worker 的最小字节数，测试可调小 */
    readonly thresholdBytes?: number
    /** worker 解析超时毫秒 */
    readonly timeoutMs?: number
}

/**
 * 解析 JSON 文本；大文本自动移出主线程。
 *
 * @param text JSON 文本
 * @param options 解析参数
 * @returns 解析结果
 * @throws {Error} 文本不是合法 JSON、解析超时或 worker 失败时抛出
 */
export async function parseJsonText(
    text: string,
    options: ParseJsonTextOptions = {},
): Promise<unknown> {
    const thresholdBytes = options.thresholdBytes ?? defaultThresholdBytes
    if (Buffer.byteLength(text, 'utf8') < thresholdBytes) {
        return JSON.parse(text)
    }
    return await parseInWorker(text, options.timeoutMs ?? defaultTimeoutMs)
}

/**
 * 在一次性 worker 中解析 JSON。
 *
 * @param text JSON 文本
 * @param timeoutMs 超时毫秒
 * @returns 解析结果
 */
function parseInWorker(text: string, timeoutMs: number): Promise<unknown> {
    return new Promise((resolve, reject) => {
        let settled = false
        let worker: Worker
        /** 结束本次解析并清理定时器/worker。 */
        const finish = (ok: boolean, value: unknown): void => {
            if (settled) {
                return
            }
            settled = true
            clearTimeout(timer)
            void worker.terminate()
            if (ok) {
                resolve(value)
            } else {
                reject(value instanceof Error ? value : new Error(String(value)))
            }
        }
        const timer = setTimeout(() => {
            finish(false, new Error('JSON 解析超时'))
        }, timeoutMs)
        timer.unref?.()
        try {
            worker = new Worker(workerScript, { eval: true, workerData: { text } })
        } catch {
            // worker 无法创建（受限环境/测试替身）时退回当前线程解析，保证功能不丢。
            settled = true
            clearTimeout(timer)
            try {
                resolve(JSON.parse(text))
            } catch (error) {
                reject(error instanceof Error ? error : new Error(String(error)))
            }
            return
        }
        worker.once('message', (message: unknown) => {
            const payload = message as {
                readonly ok?: unknown
                readonly value?: unknown
                readonly error?: unknown
            }
            if (payload?.ok === true) {
                finish(true, payload.value)
                return
            }
            finish(
                false,
                new Error(typeof payload?.error === 'string' ? payload.error : 'JSON 解析失败'),
            )
        })
        worker.once('error', () => {
            // 运行时 worker 失败时退回当前线程，避免偶发环境问题使请求失败。
            if (settled) {
                return
            }
            settled = true
            clearTimeout(timer)
            void worker.terminate()
            try {
                resolve(JSON.parse(text))
            } catch (error) {
                reject(error instanceof Error ? error : new Error(String(error)))
            }
        })
        worker.once('exit', (code) => {
            if (!settled && code !== 0) {
                finish(false, new Error(`JSON 解析 worker 异常退出（${String(code)}）`))
            }
        })
    })
}

/** 默认响应体上限：超过则拒绝，避免异常大响应拖垮内存与解析时间。 */
export const defaultMaxResponseTextBytes = 16 * 1024 * 1024

/**
 * 按字节上限读取 Response 文本；有 Content-Length 时提前拒绝，无该头时流式累计并在超限时取消读取。
 *
 * @param response fetch 响应
 * @param maxBytes 最大字节数
 * @returns 响应文本
 * @throws {Error} 响应体超过上限时抛出
 */
export async function readResponseTextLimited(
    response: Response,
    maxBytes = defaultMaxResponseTextBytes,
): Promise<string> {
    const declared = Number(response.headers.get('content-length') ?? '')
    if (Number.isFinite(declared) && declared > maxBytes) {
        await response.body?.cancel().catch(() => undefined)
        throw new Error('响应体超过上限')
    }
    const reader = response.body?.getReader()
    if (reader === undefined) {
        const text = await response.text()
        if (Buffer.byteLength(text, 'utf8') > maxBytes) {
            throw new Error('响应体超过上限')
        }
        return text
    }
    const chunks: Uint8Array[] = []
    let total = 0
    for (;;) {
        const { done, value } = await reader.read()
        if (done) {
            break
        }
        if (value === undefined) {
            continue
        }
        total += value.byteLength
        if (total > maxBytes) {
            await reader.cancel().catch(() => undefined)
            throw new Error('响应体超过上限')
        }
        chunks.push(value)
    }
    const merged = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
        merged.set(chunk, offset)
        offset += chunk.byteLength
    }
    return new TextDecoder().decode(merged)
}
