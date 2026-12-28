import type { ComputePoolLike } from '../../jobs'
import { encodeProfileImage } from '../../../domain/pixiv/profile-pack'
import type { EncodedProfileImage, ProfileImageKind } from '../../../domain/pixiv/profile-pack'
import { renderThumbnail } from '../image'
import type { ThumbSize } from './cache'

/** 缩略图渲染的跨路径在途表：同一 `albumId:seq:size` 共享一次解码。 */
const thumbRenderInflight = new Map<string, Promise<{ data: Buffer; fingerprint: string }>>()

/**
 * 按 `albumId:seq:size` 合并缩略图解码，按需生成与预取互不重复解码同一张图。
 *
 * @param albumId 相册 ID
 * @param seq 资产序号
 * @param size 档位
 * @param task 实际解码任务
 * @returns 解码结果
 */
export function renderThumbShared(
    albumId: number,
    seq: number,
    size: ThumbSize,
    task: () => Promise<{ data: Buffer; fingerprint: string }>,
): Promise<{ data: Buffer; fingerprint: string }> {
    const key = `${albumId}:${String(seq)}:${String(size)}`
    const existing = thumbRenderInflight.get(key)
    if (existing) {
        return existing
    }
    const pending = scheduleThumbRender(task).finally(() => {
        if (thumbRenderInflight.get(key) === pending) {
            thumbRenderInflight.delete(key)
        }
    })
    thumbRenderInflight.set(key, pending)
    return pending
}

/** 可选的缩略图编码计算池：配置后缩略图解码/编码在 worker 线程执行。 */
let thumbRenderPool: ComputePoolLike | null = null

/** 单次 worker 缩略图编码超时：超时后不再无限等待，交由调用方占位回退。 */
const thumbEncodeTimeoutMs = 30_000

/** 缩略图编码超时错误。 */
class ThumbnailEncodeTimeoutError extends Error {
    constructor() {
        super('缩略图编码超时')
        this.name = 'ThumbnailEncodeTimeoutError'
    }
}

/**
 * 为编码任务加超时保护。
 *
 * @param pending 编码任务
 * @returns 结果
 */
async function withEncodeTimeout<T>(pending: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | null = null
    try {
        return await Promise.race([
            pending,
            new Promise<T>((_resolve, reject) => {
                timer = setTimeout(() => {
                    reject(new ThumbnailEncodeTimeoutError())
                }, thumbEncodeTimeoutMs)
            }),
        ])
    } finally {
        if (timer !== null) {
            clearTimeout(timer)
        }
    }
}

/**
 * 注入缩略图编码计算池。
 *
 * @param pool 计算池；传 null 表示回退主线程内联
 * @returns 无
 */
export function configureThumbRenderPool(pool: ComputePoolLike | null): void {
    thumbRenderPool = pool
}

/**
 * 生成缩略图：优先提交到计算 worker，池不可用或测试内联时回退主线程渲染。
 *
 * @param filePath 源文件路径或字节
 * @param size 目标档位
 * @param quality WebP 质量
 * @returns 缩略图字节
 */
export async function renderThumbnailOffthread(
    filePath: string | Buffer,
    size: ThumbSize,
    quality = 75,
): Promise<Buffer> {
    if (!thumbRenderPool) {
        return renderThumbnail(filePath, size, quality)
    }
    try {
        const result = await withEncodeTimeout(
            typeof filePath === 'string'
                ? thumbRenderPool.run<{ data: Uint8Array }>({
                      kind: 'encode',
                      payload: { filePath, size, quality },
                  })
                : thumbRenderPool.run<{ data: Uint8Array }>({
                      kind: 'encode-buffer',
                      payload: { input: new Uint8Array(filePath), size, quality },
                  }),
        )
        return Buffer.from(result.data.buffer, result.data.byteOffset, result.data.byteLength)
    } catch (error) {
        if (error instanceof ThumbnailEncodeTimeoutError) {
            throw error
        }
        // worker 崩溃/不可用时回退主线程，保证缩略图不丢。
        return renderThumbnail(filePath, size, quality)
    }
}

/**
 * 把 Pixiv 头像/封面编码提交到编码 worker；池不可用或异常时回退主线程。
 *
 * @param kind 图片种类
 * @param input 上游原始字节
 * @returns 编码后的 WebP 与尺寸
 */
export async function encodeProfileImageOffthread(
    kind: ProfileImageKind,
    input: Buffer,
): Promise<EncodedProfileImage> {
    if (!thumbRenderPool) {
        return encodeProfileImage(kind, input)
    }
    try {
        const result = await thumbRenderPool.run<{
            data: Uint8Array
            width: number
            height: number
        }>({
            kind: 'encode-profile',
            payload: { imageKind: kind, input: new Uint8Array(input) },
        })
        return {
            data: Buffer.from(result.data.buffer, result.data.byteOffset, result.data.byteLength),
            width: result.width,
            height: result.height,
        }
    } catch {
        return encodeProfileImage(kind, input)
    }
}

/** 缩略图解码/编码并发上限：限制同时在途的 sharp/libvips 位图，避免内存峰值。 */
const thumbRenderConcurrency = 6

/** 当前在途的缩略图渲染数。 */
let thumbRenderActive = 0

/** 等待缩略图渲染槽位的队列。 */
const thumbRenderQueue: (() => void)[] = []

/**
 * 在全局缩略图并发槽位内执行一次渲染任务；槽位释放后唤醒队首任务。
 *
 * @param task 渲染任务
 * @returns 渲染结果
 */
function scheduleThumbRender(
    task: () => Promise<{ data: Buffer; fingerprint: string }>,
): Promise<{ data: Buffer; fingerprint: string }> {
    return new Promise((resolve, reject) => {
        const run = (): void => {
            thumbRenderActive += 1
            Promise.resolve()
                .then(task)
                .then(resolve, reject)
                .finally(() => {
                    thumbRenderActive -= 1
                    const next = thumbRenderQueue.shift()
                    next?.()
                })
        }
        if (thumbRenderActive < thumbRenderConcurrency) {
            run()
        } else {
            thumbRenderQueue.push(run)
        }
    })
}
