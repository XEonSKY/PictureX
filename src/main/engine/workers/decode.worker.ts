/**
 * HEIC / TIFF / RAW → JPEG 解码 worker。
 *
 * 独立进程执行大文件读入与原生解码，主进程只派工与转发结果；原生段错或超大文件失败只崩子进程，
 * 池会重起下一个 worker。入口兼容 `worker_threads` 与 `child_process.fork`（见 `worker-transport`）。
 * 实际转码逻辑与主进程内联兜底共用 `heic-decode-core`。
 */
import { decodeHeicPreviewFile } from '../../protocols/heic-decode-core'
import { createWorkerTransport } from '../worker-transport'

/** 解码请求消息（发往子进程）。 */
interface DecodeRequest {
    readonly id: number
    readonly path: string
}

/** 解码响应消息（子进程回传，内部构造故字段可变）。 */
interface DecodeResponse {
    id: number
    ok: boolean
    result?: Buffer
    error?: string
}

const port = createWorkerTransport()

port.onMessage((message) => {
    const request = message as DecodeRequest
    void (async () => {
        const response: DecodeResponse = { id: request.id, ok: false }
        try {
            const buffer = await decodeHeicPreviewFile(request.path)
            if (buffer === null) {
                response.error = 'decode failed or over size limit'
            } else {
                response.ok = true
                response.result = buffer
            }
        } catch (error) {
            response.error = error instanceof Error ? error.message : String(error)
        }
        port.postMessage(response)
    })()
})
