import { hashFile } from '../../data/import'
import { createWorkerTransport } from '../transport'

/** 哈希任务消息。 */
interface HashTaskMessage {
    /** 任务描述 */
    readonly task: {
        /** 任务种类 */
        readonly kind: 'hash'
        /** 载荷 */
        readonly payload: { readonly path: string }
    }
}

const port = createWorkerTransport()

port.onMessage((message) => {
    const task = (message as HashTaskMessage).task
    void (async () => {
        try {
            const sha256 = await hashFile(task.payload.path)
            port.postMessage({ ok: true, result: sha256 })
        } catch (error) {
            port.postMessage({
                ok: false,
                error: error instanceof Error ? error.message : String(error),
            })
        }
    })()
})
