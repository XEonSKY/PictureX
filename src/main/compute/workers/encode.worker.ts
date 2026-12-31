import { loadSharp, renderThumbnail } from '../../data/media/image'
import { encodeProfileImage } from '../../domain/pixiv/profile-pack'
import type { ProfileImageKind } from '../../domain/pixiv/profile-pack'
import { createWorkerTransport } from '../transport'
import { thumbMediumSize } from '../../../renderer/contracts/thumbnail-sizes'

/** 缩略图编码任务消息。 */
interface EncodeTaskMessage {
    /** 任务描述 */
    readonly task: {
        /** 任务种类 */
        readonly kind: 'encode' | 'encode-buffer' | 'encode-profile' | 'image-metadata'
        /** 载荷 */
        readonly payload: {
            filePath?: string
            size?: number
            quality?: number
            imageKind?: ProfileImageKind
            input?: Uint8Array
        }
    }
}

const port = createWorkerTransport()

port.onMessage((message) => {
    const task = (message as EncodeTaskMessage).task
    void (async () => {
        try {
            if (task.kind === 'image-metadata') {
                const sharp = await loadSharp()
                const metadata = await sharp(
                    Buffer.from(task.payload.input ?? new Uint8Array()),
                ).metadata()
                port.postMessage({
                    ok: true,
                    result: { width: metadata.width ?? 0, height: metadata.height ?? 0 },
                })
                return
            }
            if (task.kind === 'encode-profile') {
                const encoded = await encodeProfileImage(
                    task.payload.imageKind ?? 'thumb',
                    Buffer.from(task.payload.input ?? new Uint8Array()),
                )
                const data = new Uint8Array(encoded.data)
                port.postMessage(
                    {
                        ok: true,
                        result: { data, width: encoded.width, height: encoded.height },
                    },
                    [data.buffer],
                )
                return
            }
            const source =
                task.kind === 'encode-buffer'
                    ? Buffer.from(task.payload.input ?? new Uint8Array())
                    : (task.payload.filePath ?? '')
            const data = await renderThumbnail(
                source,
                (task.payload.size ?? thumbMediumSize) as Parameters<typeof renderThumbnail>[1],
                task.payload.quality ?? 75,
            )
            const bytes = new Uint8Array(data)
            port.postMessage({ ok: true, result: { data: bytes } }, [bytes.buffer])
        } catch (error) {
            port.postMessage({
                ok: false,
                error: error instanceof Error ? error.message : String(error),
            })
        }
    })()
})
