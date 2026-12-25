import { histogramFromRgba, type Histogram } from './histogram'

/** Worker 响应。 */
interface HistogramWorkerResponse {
    readonly id: number
    readonly histogram?: Histogram
    readonly error?: string
}

interface Pending {
    readonly resolve: (histogram: Histogram) => void
    readonly reject: (error: Error) => void
}

let worker: Worker | null = null
let workerFailed = false
let requestId = 0
const pending = new Map<number, Pending>()

/**
 * 懒创建直方图 Worker；环境不支持或加载失败时降级同步计算。
 *
 * @returns Worker 实例；不可用时为 null
 */
function ensureWorker(): Worker | null {
    if (workerFailed || typeof Worker === 'undefined') {
        return null
    }
    if (worker) {
        return worker
    }
    try {
        worker = new Worker(new URL('./histogram-worker.ts', import.meta.url), { type: 'module' })
        worker.onmessage = (event: MessageEvent<HistogramWorkerResponse>) => {
            const data = event.data
            const entry = pending.get(data.id)
            if (!entry) {
                return
            }
            pending.delete(data.id)
            if (data.histogram) {
                entry.resolve(data.histogram)
            } else {
                entry.reject(new Error(data.error ?? '直方图 Worker 计算失败'))
            }
        }
        worker.onerror = () => {
            workerFailed = true
            worker?.terminate()
            worker = null
            for (const [, entry] of pending) {
                entry.reject(new Error('直方图 Worker 异常'))
            }
            pending.clear()
        }
        return worker
    } catch {
        workerFailed = true
        return null
    }
}

/**
 * 优先在 Worker 中统计直方图，避免 256px 采样循环阻塞查看器交互。
 *
 * 像素数据会复制一份再转移给 Worker，这样 Worker 失败时仍能同步回退。
 *
 * @param data RGBA 字节
 * @param bins 桶数，缺省 256
 * @returns 直方图
 */
export async function computeHistogramAsync(
    data: Uint8ClampedArray,
    bins = 256,
): Promise<Histogram> {
    const target = ensureWorker()
    if (!target) {
        return histogramFromRgba(data, bins)
    }
    requestId += 1
    const id = requestId
    const copy = data.slice().buffer
    try {
        return await new Promise<Histogram>((resolve, reject) => {
            pending.set(id, { resolve, reject })
            target.postMessage({ id, buffer: copy, bins }, [copy])
        })
    } catch {
        pending.delete(id)
        return histogramFromRgba(data, bins)
    }
}
