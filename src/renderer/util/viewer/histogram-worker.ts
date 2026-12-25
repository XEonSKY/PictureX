import { histogramFromRgba } from './histogram'

/** Worker 请求：像素缓冲所有权转移进来，避免复制大数组。 */
interface HistogramWorkerRequest {
    readonly id: number
    readonly buffer: ArrayBuffer
    readonly bins?: number
}

const scope = self as unknown as {
    onmessage: ((event: MessageEvent<HistogramWorkerRequest>) => void) | null
    postMessage: (message: unknown) => void
}

scope.onmessage = (event) => {
    const { id, buffer, bins } = event.data
    try {
        const histogram = histogramFromRgba(new Uint8ClampedArray(buffer), bins)
        scope.postMessage({ id, histogram })
    } catch (error) {
        scope.postMessage({
            id,
            error: error instanceof Error ? error.message : String(error),
        })
    }
}
