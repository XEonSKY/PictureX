import { protocol } from 'electron'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { KernelRequest, KernelResponse, RouteSchema } from '../../renderer/contracts'
import {
    getAssetMediaRoute,
    getAssetThumbnailRoute,
    type ResponseOf,
} from '../../renderer/contracts'
import { verifyMediaUrl } from '../../renderer/contracts/signing'
import { resolveInsideRoot } from '../data/util'
import { mediaCorsHeaders, protocolErrorResponse, streamFileResponse } from './http'
import { heicPreviewJpeg, needsHeicPreview } from './heic-preview'
import { readThumbForProtocolConditional } from '../data/media/thumbs/read'
import { getCachedThumbBytes, rememberThumbBytes } from '../data/media/thumbs/byte-lru'
import {
    isRecentThumbMiss,
    rememberThumbMiss,
    thumbMissKey,
} from '../data/media/thumbs/negative-cache'
import type { ThumbSize } from '../data/media/thumbs/paths'
import { thumbnailTiers, thumbMediumSize } from '../../renderer/contracts/thumbnail-sizes'

// 预览格式判定与主进程共用同一份实现，避免两套识别规则漂移。
export { needsHeicPreview } from './heic-preview'

/** 媒体协议依赖。 */
export interface MediaProtocolOptions {
    /** 媒体 URL 签名密钥 */
    mediaSecret: string
    /** 解析引擎数据目录 */
    resolveEngineDataDir: () => string
    /** 直接调用主进程内核；缺省时媒体请求返回不可用 */
    invoke?: (envelope: KernelRequest) => Promise<KernelResponse<unknown>>
    /** 取消在途内核请求（超时后释放主进程后续工作） */
    cancel?: (id: string) => void
}

/** 媒体协议注册结果。 */
export interface MediaProtocolHandle {
    /**
     * 解析带签名的媒体 URL 对应的原图真实路径。
     *
     * @param url 带签名的媒体 URL
     * @returns 原图绝对路径；签名非法、路径越界或内核不可用时为 null
     */
    resolveMediaPath: (url: string) => Promise<string | null>
}

/** 控制通道默认超时：缩略图与原图元信息都应是毫秒级读操作。 */
const engineRequestTimeoutMs = 10_000

const validThumbSizes: readonly number[] = thumbnailTiers

/**
 * 创建失败响应。
 *
 * @param message 说明
 * @returns 失败信封
 */
function unavailable(message: string): KernelResponse<unknown> {
    return { ok: false, error: { code: 'UNAVAILABLE', message } }
}

/**
 * 为一次内核调用加超时保护。
 *
 * @param pending 内核调用 Promise
 * @param timeoutMs 超时毫秒数
 * @returns 响应信封；超时返回 UNAVAILABLE
 */
async function withTimeout<T>(
    pending: Promise<KernelResponse<T>>,
    timeoutMs: number,
    onTimeout?: () => void,
    signal?: AbortSignal,
): Promise<KernelResponse<T>> {
    let timer: ReturnType<typeof setTimeout> | null = null
    let onAbort: (() => void) | null = null
    try {
        return await Promise.race([
            pending,
            new Promise<KernelResponse<T>>((resolve) => {
                const fail = (message: string): void => {
                    onTimeout?.()
                    resolve(unavailable(message) as KernelResponse<T>)
                }
                timer = setTimeout(() => {
                    fail('内核响应超时')
                }, timeoutMs)
                if (signal) {
                    onAbort = () => fail('请求已取消')
                    if (signal.aborted) {
                        onAbort()
                    } else {
                        signal.addEventListener('abort', onAbort, { once: true })
                    }
                }
            }),
        ])
    } finally {
        if (timer) {
            clearTimeout(timer)
        }
        if (signal && onAbort) {
            signal.removeEventListener('abort', onAbort)
        }
    }
}

/**
 * 注册 pxasset:// 媒体协议。
 *
 * 校验签名后通过引擎只读路由解析缩略图与原图，主进程不打开数据库、
 * 不解析相册清单；缩略图缺失档位由引擎就近回退，全部缺失返回 404，
 * 由渲染层展示占位，绝不回退解码原图。预览变体对 HEIC/HEIF 转码为
 * JPEG，其余格式直接返回原文件，渲染层可无条件使用预览地址。
 *
 * @param options 媒体协议依赖
 * @returns 协议控制句柄
 */
export function registerMediaProtocol(options: MediaProtocolOptions): MediaProtocolHandle {
    const { mediaSecret } = options
    // 缩略图字节交给 Chromium 对 pxasset:// 的 ETag 与短 max-age 缓存，
    // 主进程不再持有字节 LRU，避免大网格下常驻内存；仅保留少量元信息缓存。
    /** 单个缩略图条目的最大长度，防御异常响应导致的超大分配。 */
    const thumbMaxBytes = 8 * 1024 * 1024
    let requestCounter = 0
    /** 缩略图恢复结果：只有确认缺失才写负缓存，取消/繁忙留给下一次请求重试。 */
    type ThumbRecoveryResult = 'ok' | 'missing' | 'unavailable'
    /** 同一缩略图键的按需生成合并：多个并发协议请求只触发一次内核生成。 */
    const thumbRecoveryInflight = new Map<string, Promise<ThumbRecoveryResult>>()

    /**
     * 通过内核路由触发一次有界按需生成。
     *
     * @param albumId 相册 ID
     * @param seq 资产序号
     * @param size 目标档位
     * @returns 生成并落盘成功时为 true
     */
    function recoverThumb(
        albumId: number,
        seq: number,
        size: number,
        signal?: AbortSignal,
    ): Promise<ThumbRecoveryResult> {
        if (signal?.aborted) {
            return Promise.resolve('unavailable')
        }
        const key = `${String(albumId)}:${String(seq)}:${String(size)}`
        const existing = thumbRecoveryInflight.get(key)
        if (existing) {
            return existing
        }
        const task = (async (): Promise<ThumbRecoveryResult> => {
            try {
                const generated = await requestEngine<ResponseOf<typeof getAssetThumbnailRoute>>(
                    getAssetThumbnailRoute,
                    {
                        albumId: String(albumId),
                        seq: String(seq),
                        size: String(size),
                    },
                    60_000,
                    signal,
                )
                if (generated.ok) {
                    return 'ok'
                }
                return generated.error.code === 'NOT_FOUND' ? 'missing' : 'unavailable'
            } catch {
                return 'unavailable'
            }
        })()
        thumbRecoveryInflight.set(key, task)
        void task.finally(() => {
            if (thumbRecoveryInflight.get(key) === task) {
                thumbRecoveryInflight.delete(key)
            }
        })
        return task
    }

    /**
     * 直接调用主进程内核命令。
     *
     * @param route 命令定义
     * @param params 命令参数
     * @param timeoutMs 超时毫秒数，默认 10 秒
     * @returns 响应信封；未注入内核调用器时返回 UNAVAILABLE
     */
    function requestEngine<T>(
        route: RouteSchema,
        params: Record<string, string> = {},
        timeoutMs: number = engineRequestTimeoutMs,
        signal?: AbortSignal,
    ): Promise<KernelResponse<T>> {
        const invoke = options.invoke
        if (!invoke) {
            return Promise.resolve(unavailable('内核未就绪') as KernelResponse<T>)
        }
        const id = `media-${String((requestCounter += 1))}`
        const envelope: KernelRequest = {
            id,
            command: route.command,
            params,
            query: {},
            body: null,
            ...(route.timeout === undefined ? {} : { timeout: route.timeout }),
        }
        return withTimeout(
            invoke(envelope) as Promise<KernelResponse<T>>,
            timeoutMs,
            () => options.cancel?.(id),
            signal,
        )
    }

    /**
     * 解析原图真实路径；引擎已做相对路径校验，主进程再拒绝符号链接越界。
     *
     * @param albumId 相册 ID
     * @param seq 资产序号
     * @returns 真实路径与 MIME；不可用时为 null
     */
    /** 原图路径缓存：视频 Range 请求密集，避免每个分段都走一次引擎与 realpath。 */
    const originalCache = new Map<
        string,
        { path: string; mime: string; expiresAt: number; size: number; mtimeMs: number }
    >()
    const originalCacheTtlMs = 5 * 60_000
    const originalCacheLimit = 64

    async function resolveOriginal(
        albumId: number,
        seq: number,
    ): Promise<{ path: string; mime: string } | null> {
        const key = `${albumId}:${String(seq)}`
        const cached = originalCache.get(key)
        if (cached && cached.expiresAt > Date.now()) {
            // 编辑重写/外部替换可能改变存储键或文件版本：命中时轻量 stat 校验，失效则重新解析。
            const info = await stat(cached.path).catch(() => null)
            if (
                info !== null &&
                info.isFile() &&
                info.size === cached.size &&
                info.mtimeMs === cached.mtimeMs
            ) {
                return { path: cached.path, mime: cached.mime }
            }
            originalCache.delete(key)
        }
        const response = await requestEngine<ResponseOf<typeof getAssetMediaRoute>>(
            getAssetMediaRoute,
            { albumId: String(albumId), seq: String(seq) },
        )
        if (!response.ok) {
            return null
        }
        const realPath = await resolveInsideRoot(response.data.root, response.data.path)
        if (!realPath) {
            return null
        }
        const info = await stat(realPath).catch(() => null)
        if (info === null) {
            return null
        }
        const entry = {
            path: realPath,
            mime: response.data.mime || 'application/octet-stream',
            expiresAt: Date.now() + originalCacheTtlMs,
            size: info.size,
            mtimeMs: info.mtimeMs,
        }
        if (originalCache.size >= originalCacheLimit) {
            const oldest = originalCache.keys().next().value
            if (oldest !== undefined && oldest !== key) {
                originalCache.delete(oldest)
            }
        }
        originalCache.set(key, entry)
        return { path: entry.path, mime: entry.mime }
    }

    /**
     * 解析媒体 URL 对应的原图真实路径。
     *
     * 剪贴板复制等主进程能力需要本地文件路径，这里复用协议层已有的
     * 签名校验与路径守卫，避免另开一套解析逻辑。
     *
     * @param url 带签名的媒体 URL
     * @returns 原图绝对路径；校验失败或引擎不可用时为 null
     */
    async function resolveMediaPath(url: string): Promise<string | null> {
        const verified = verifyMediaUrl(mediaSecret, url)
        if (!verified) {
            return null
        }
        const original = await resolveOriginal(verified.albumId, verified.seq)
        return original?.path ?? null
    }

    protocol.handle('pxasset', async (request) => {
        const verified = verifyMediaUrl(mediaSecret, request.url)
        if (!verified) {
            return new Response('Forbidden', { status: 403 })
        }
        try {
            if (verified.kind === 'thumb') {
                const requested = verified.size ?? thumbMediumSize
                if (!validThumbSizes.includes(requested)) {
                    return new Response('Not Found', { status: 404 })
                }
                // 缩略图在协议层直接读内存索引 + fd 池，绕开内核信封/序列化，不读时校验 CRC。
                const cacheRoot = join(options.resolveEngineDataDir(), 'cache')
                const missKey = thumbMissKey(cacheRoot, verified.albumId, verified.seq, requested)
                const recentlyMissed = isRecentThumbMiss(missKey, Date.now())
                let thumb = recentlyMissed
                    ? null
                    : await readThumbForProtocolConditional(
                          cacheRoot,
                          verified.albumId,
                          verified.seq,
                          requested as ThumbSize,
                          request.headers.get('if-none-match'),
                          false,
                      )
                if (!thumb) {
                    const memory = getCachedThumbBytes(
                        cacheRoot,
                        verified.albumId,
                        verified.seq,
                        requested as ThumbSize,
                    )
                    if (memory) {
                        const ifNoneMatch = request.headers.get('if-none-match')
                        thumb =
                            ifNoneMatch === `"${memory.revision}"`
                                ? {
                                      status: 'not-modified' as const,
                                      meta: {
                                          size: requested as ThumbSize,
                                          revision: memory.revision,
                                          fallback: false,
                                      },
                                  }
                                : {
                                      status: 'ok' as const,
                                      data: memory.data,
                                      revision: memory.revision,
                                      fallback: false,
                                  }
                    }
                }
                if (!thumb && !recentlyMissed) {
                    // 只有内存索引 miss 时才进入按需生成；生成逻辑复用内核路由的并发上限、
                    // 同 key 合并与取消。取消/繁忙不写负缓存，避免回滚视口后长时间破图。
                    const recovery = await recoverThumb(
                        verified.albumId,
                        verified.seq,
                        requested,
                        request.signal,
                    )
                    if (recovery === 'ok') {
                        thumb = await readThumbForProtocolConditional(
                            cacheRoot,
                            verified.albumId,
                            verified.seq,
                            requested as ThumbSize,
                            request.headers.get('if-none-match'),
                            false,
                        )
                    }
                    if (recovery === 'missing') {
                        rememberThumbMiss(missKey, Date.now())
                    }
                }
                if (!thumb || (thumb.status === 'ok' && thumb.data.length > thumbMaxBytes)) {
                    return new Response('Not Found', {
                        status: 404,
                        headers: { 'Cache-Control': 'no-store' },
                    })
                }
                const revision =
                    thumb.status === 'not-modified' ? thumb.meta.revision : thumb.revision
                const etag = `"${revision}"`
                // 仅当 URL 中的内容版本与当前字节一致时才允许浏览器长期 immutable 缓存；
                // 旧版本 URL 仍走短缓存，避免重建后旧地址固化新内容。
                const cacheableForever = verified.rev !== null && verified.rev === revision
                const headers: Record<string, string> = {
                    'Content-Type': 'image/webp',
                    'Cache-Control': cacheableForever
                        ? 'private, max-age=31536000, immutable'
                        : 'private, max-age=300',
                    ETag: etag,
                    ...mediaCorsHeaders(request),
                }
                if (thumb.status === 'not-modified') {
                    return new Response(null, { status: 304, headers })
                }
                if (thumb.data.length <= thumbMaxBytes) {
                    rememberThumbBytes(
                        cacheRoot,
                        verified.albumId,
                        verified.seq,
                        requested as ThumbSize,
                        thumb.revision,
                        thumb.data,
                    )
                }
                // 直接使用读出的 Buffer 作为响应体，不再二次复制整张图。
                return new Response(
                    thumb.data as unknown as ConstructorParameters<typeof Response>[0],
                    { headers },
                )
            }
            const original = await resolveOriginal(verified.albumId, verified.seq)
            if (!original) {
                return new Response('Not Found', { status: 404 })
            }
            if (verified.kind === 'preview') {
                // 非 HEIC 原图 Chromium 可直接解码，渲染层因此能无条件使用预览地址。
                if (!needsHeicPreview(original.mime, original.path)) {
                    return await streamFileResponse(
                        original.path,
                        original.mime,
                        request,
                        'private, max-age=3600',
                    )
                }
                const preview = await heicPreviewJpeg(original.path)
                if (!preview) {
                    return new Response('Not Found', { status: 404 })
                }
                return new Response(new Uint8Array(preview), {
                    headers: {
                        'Content-Type': 'image/jpeg',
                        'Cache-Control': 'private, max-age=3600',
                        ...mediaCorsHeaders(request),
                    },
                })
            }
            return await streamFileResponse(
                original.path,
                original.mime,
                request,
                'private, max-age=3600',
            )
        } catch (error) {
            return protocolErrorResponse(error, { protocol: 'pxasset', url: request.url })
        }
    })

    return { resolveMediaPath }
}
