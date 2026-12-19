import { analyzeAssetFile } from '..'
import type { AnalyzeAssetInput } from '..'
import { createWorkerTransport } from '../worker-transport'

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

const port = createWorkerTransport()

port.onMessage((message) => {
    const task = (message as AnalyzeTaskMessage).task
    void (async () => {
        try {
            const result = await analyzeAssetFile(task.payload)
            port.postMessage({ ok: true, result })
        } catch (error) {
            port.postMessage({
                ok: false,
                error: error instanceof Error ? error.message : String(error),
            })
        }
    })()
})
