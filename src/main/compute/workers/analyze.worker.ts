import { analyzeAssetFile } from '../../data/media'
import type { AnalyzeAssetInput } from '../../data/media'
import { createWorkerTransport } from '../transport'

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
