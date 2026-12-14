import { parentPort } from 'node:worker_threads'
import { hashFile } from '@picturex/engine'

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

if (!parentPort) {
    throw new Error('hash-worker 必须由 worker_threads 启动')
}

const port = parentPort

port.on('message', (message: HashTaskMessage) => {
    void (async () => {
        try {
            const sha256 = await hashFile(message.task.payload.path)
            port.postMessage({ ok: true, result: sha256 })
        } catch (error) {
            port.postMessage({
                ok: false,
                error: error instanceof Error ? error.message : String(error),
            })
        }
    })()
})
