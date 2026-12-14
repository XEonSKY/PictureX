import { parentPort } from 'node:worker_threads'
import { analyzeAssetFile } from '@picturex/engine'
import type { AnalyzeAssetInput } from '@picturex/engine'

/** 资产分析任务消息。 */
interface AnalyzeTaskMessage {
    /** 任务描述 */
    readonly task: {
        /** 任务种类 */
        readonly kind: 'analyze'
        /** 载荷 */
        readonly payload: AnalyzeAssetInput
    }
}

if (!parentPort) {
    throw new Error('analyze-worker 必须由 worker_threads 启动')
}

const port = parentPort

port.on('message', (message: AnalyzeTaskMessage) => {
    void (async () => {
        try {
            const result = await analyzeAssetFile(message.task.payload)
            port.postMessage({ ok: true, result })
        } catch (error) {
            port.postMessage({
                ok: false,
                error: error instanceof Error ? error.message : String(error),
            })
        }
    })()
})
