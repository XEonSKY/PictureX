// 直接指向具体模块：经 `data/media` 桶文件会连带拉起主进程依赖（zod 等），打包后
// worker 运行在 app.asar.unpacked，无法解析这些未解包的第三方包。
import { analyzeAssetFile, type AnalyzeAssetInput } from '../../data/media/analyze'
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
