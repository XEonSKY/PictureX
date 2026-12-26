// 直接指向具体模块：经 `data/import` 桶文件会连带拉起主进程依赖，打包后 worker
// 运行在 app.asar.unpacked，无法解析这些未解包的第三方包。
import { copyFileAndHash, hashFile } from '../../data/import/hash'
import { createWorkerTransport } from '../transport'

/** 哈希任务消息。 */
interface HashTaskMessage {
    /** 任务描述 */
    readonly task: {
        /** 任务种类 */
        readonly kind: 'hash'
        /** 载荷 */
        readonly payload: { readonly path: string; readonly destinationPath?: string }
    }
}

const port = createWorkerTransport()

port.onMessage((message) => {
    const task = (message as HashTaskMessage).task
    void (async () => {
        try {
            const destinationPath = task.payload.destinationPath
            const sha256 =
                destinationPath === undefined
                    ? await hashFile(task.payload.path)
                    : await copyFileAndHash(task.payload.path, destinationPath)
            port.postMessage({ ok: true, result: sha256 })
        } catch (error) {
            port.postMessage({
                ok: false,
                error: error instanceof Error ? error.message : String(error),
            })
        }
    })()
})
