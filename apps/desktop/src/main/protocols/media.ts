import { MessageChannelMain, protocol } from 'electron'
import type { RequestEnvelope, ResponseEnvelope } from '@picturex/contracts'
import { getAssetMediaRoute, getAssetThumbnailRoute, type ResponseOf } from '@picturex/contracts'
import { verifyMediaUrl } from '@picturex/contracts/signing'
import { resolveInsideRoot } from '../lib/path-guard'
import { streamFileResponse } from './http'
import { heicPreviewJpeg, needsHeicPreview } from './heic-preview'
import { decodeThumbPayload, thumbCacheKey } from './thumb-cache'

// 预览格式判定与主进程共用同一份实现，避免两套识别规则漂移。
export { needsHeicPreview } from './heic-preview'

/** 媒体协议依赖。 */
export interface MediaProtocolOptions {
    /** 媒体 URL 签名密钥 */
    mediaSecret: string
    /** 解析引擎数据目录 */
    resolveEngineDataDir: () => string
}

/** 媒体协议注册结果，用于在引擎就绪/重启时挂载控制通道。 */
export interface MediaProtocolHandle {
    /**
     * 挂载引擎只读控制通道；重复挂载会先释放旧通道。
     *
     * @param child 引擎 utilityProcess
     * @returns 无
     */
    attachEngine: (child: Electron.UtilityProcess) => void
    /** 释放控制通道并失败所有挂起请求。 */
    detachEngine: () => void
    /**
     * 解析带签名的媒体 URL 对应的原图真实路径。
     *
     * 只接受通过签名校验的 `pxasset://` 地址，再由引擎路由与控制通道的路径守卫
     * 双重校验越界，主进程不自行拼接相册目录。
     *
     * @param url 带签名的媒体 URL
     * @returns 原图绝对路径；签名非法、路径越界或引擎不可用时为 null
     */
    resolveMediaPath: (url: string) => Promise<string | null>
}

/** 已挂起的引擎请求。 */
interface PendingEngineRequest {
    /** 响应回调 */
    readonly resolve: (response: ResponseEnvelope<unknown>) => void
    /** 超时定时器 */
    readonly timer: ReturnType<typeof setTimeout>
}

/** 控制通道默认超时：缩略图与原图元信息都应是毫秒级读操作。 */
const engineRequestTimeoutMs = 10_000

/** 大档位缩略图超时：4096 档在慢盘上单张读取可能超过 10 秒。 */
const engineLargeThumbTimeoutMs = 30_000

/**
 * 按请求档位选择超时。
 *
 * @param size 缩略图档位
 * @returns 超时毫秒数
 */
function thumbTimeoutFor(size: number): number {
    return size >= 1024 ? engineLargeThumbTimeoutMs : engineRequestTimeoutMs
}

/**
 * 创建失败响应。
 *
 * @param message 说明
 * @returns 失败信封
 */
function unavailable(message: string): ResponseEnvelope<unknown> {
    return { ok: false, error: { code: 'UNAVAILABLE', message } }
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
    const thumbCache = new Map<string, { buffer: Buffer; fallback: boolean }>()
    let thumbCacheBytes = 0
    // Chromium 已对 pxasset:// 响应做磁盘/内存缓存，主进程只保留少量热点，避免重复占用内存。
    const thumbCacheLimit = 256
    const thumbCacheBytesLimit = 32 * 1024 * 1024
    /**
     * 每个「相册 + 序号 + 档位」最近一次已知的 pack 版本。
     *
     * 有了版本才能拼出进程内缓存键；没有版本时直接取字节，省掉「先问版本、
     * 再取字节」的两次引擎往返。冷启动首屏的每一张图都少一次 IPC 与磁盘探测。
     */
    const revisionIndex = new Map<string, string>()
    const revisionIndexLimit = 1024
    /** 单个缩略图条目的最大长度，防御异常响应导致的超大分配。 */
    const thumbMaxBytes = 8 * 1024 * 1024
    const pending = new Map<string, PendingEngineRequest>()
    let controlPort: Electron.MessagePortMain | null = null
    let requestCounter = 0

    /**
     * 失败所有挂起请求（引擎重启或控制通道释放时）。
     *
     * @param message 失败原因
     * @returns 无
     */
    function failPending(message: string): void {
        for (const [id, request] of pending) {
            clearTimeout(request.timer)
            pending.delete(id)
            request.resolve(unavailable(message))
        }
    }

    /**
     * 通过引擎只读路由发起请求。
     *
     * @param path 请求路径
     * @param query 查询参数
     * @param timeoutMs 超时毫秒数，默认 10 秒
     * @returns 响应信封；控制通道未就绪时返回 UNAVAILABLE
     */
    function requestEngine<T>(
        path: string,
        query: Record<string, string> = {},
        timeoutMs: number = engineRequestTimeoutMs,
    ): Promise<ResponseEnvelope<T>> {
        const port = controlPort
        if (!port) {
            return Promise.resolve(unavailable('引擎未就绪') as ResponseEnvelope<T>)
        }
        const id = `media-${String((requestCounter += 1))}`
        const envelope: RequestEnvelope = {
            id,
            method: 'GET',
            path,
            params: {},
            query,
            body: null,
        }
        return new Promise<ResponseEnvelope<T>>((resolve) => {
            const timer = setTimeout(() => {
                pending.delete(id)
                resolve(unavailable('引擎响应超时') as ResponseEnvelope<T>)
            }, timeoutMs)
            pending.set(id, {
                resolve: (response) => {
                    resolve(response as ResponseEnvelope<T>)
                },
                timer,
            })
            port.postMessage({ kind: 'request', envelope })
        })
    }

    /**
     * 处理控制通道消息；只关心与在途请求匹配的响应。
     *
     * @param message 原始消息
     * @returns 无
     */
    function handleControlMessage(message: unknown): void {
        const data = message as
            { kind?: string; id?: string; response?: ResponseEnvelope<unknown> } | undefined
        if (data?.kind !== 'response' || !data.id) {
            return
        }
        const entry = pending.get(data.id)
        if (!entry) {
            return
        }
        pending.delete(data.id)
        clearTimeout(entry.timer)
        entry.resolve(data.response ?? unavailable('引擎响应缺失'))
    }

    /**
     * 把缩略图写入进程内 LRU；键包含引擎返回的 pack 物理版本，
     * 垃圾回收重写 pack 后版本变化，旧缓存自然失效。
     *
     * @param key 缓存键
     * @param buffer 缩略图字节
     * @returns 无
     */
    function storeThumb(key: string, buffer: Buffer, fallback: boolean): void {
        const cached = thumbCache.get(key)
        if (cached) {
            thumbCacheBytes -= cached.buffer.length
            thumbCache.delete(key)
        }
        while (
            thumbCache.size >= thumbCacheLimit ||
            thumbCacheBytes + buffer.length > thumbCacheBytesLimit
        ) {
            const oldestKey = thumbCache.keys().next().value
            if (oldestKey === undefined) {
                break
            }
            const oldest = thumbCache.get(oldestKey)
            thumbCache.delete(oldestKey)
            thumbCacheBytes -= oldest?.buffer.length ?? 0
        }
        thumbCache.set(key, { buffer, fallback })
        thumbCacheBytes += buffer.length
    }

    /**
     * 记录某个缩略图组合最近一次观察到的 pack 版本。
     *
     * 只保留最近有限条，超出时淘汰最早记录；记录丢失只会让下一次多走一趟，
     * 不影响正确性。
     *
     * @param baseKey 相册:序号:档位
     * @param revision pack 物理版本
     * @returns 无
     */
    function rememberRevision(baseKey: string, revision: string): void {
        if (revisionIndex.size >= revisionIndexLimit) {
            const oldestKey = revisionIndex.keys().next().value
            if (oldestKey !== undefined) {
                revisionIndex.delete(oldestKey)
            }
        }
        revisionIndex.set(baseKey, revision)
    }

    /**
     * 读取缩略图；进程内缓存命中时直接返回。
     *
     * 已知 pack 版本时先查进程内缓存；未命中或版本未知时只发起一次引擎请求，
     * 字节与版本一起返回，避免为取版本多跑一次 IPC。
     *
     * @param albumId 相册 ID
     * @param seq 资产序号
     * @param size 请求档位
     * @returns 字节、是否回退与缓存控制；不可用时为 null
     */
    async function loadThumb(
        albumId: string,
        seq: number,
        size: number,
    ): Promise<{ buffer: Buffer; fallback: boolean } | null> {
        const baseKey = `${albumId}:${String(seq)}:${String(size)}`
        const knownRevision = revisionIndex.get(baseKey)
        if (knownRevision !== undefined) {
            const key = thumbCacheKey(albumId, seq, size, knownRevision)
            const cached = thumbCache.get(key)
            if (cached) {
                thumbCache.delete(key)
                thumbCache.set(key, cached)
                return cached
            }
        }
        const path = `/albums/${albumId}/assets/${String(seq)}/thumbnails/${String(size)}`
        const response = await requestEngine<ResponseOf<typeof getAssetThumbnailRoute>>(
            path,
            {},
            thumbTimeoutFor(size),
        )
        if (!response.ok) {
            return null
        }
        const buffer = decodeThumbPayload(response.data)
        if (buffer.length === 0 || buffer.length > thumbMaxBytes) {
            return null
        }
        rememberRevision(baseKey, response.data.revision)
        storeThumb(
            thumbCacheKey(albumId, seq, size, response.data.revision),
            buffer,
            response.data.fallback,
        )
        return { buffer, fallback: response.data.fallback }
    }

    /**
     * 解析原图真实路径；引擎已做相对路径校验，主进程再拒绝符号链接越界。
     *
     * @param albumId 相册 ID
     * @param seq 资产序号
     * @returns 真实路径与 MIME；不可用时为 null
     */
    /** 原图路径缓存：视频 Range 请求密集，避免每个分段都走一次引擎与 realpath。 */
    const originalCache = new Map<string, { path: string; mime: string; expiresAt: number }>()
    const originalCacheTtlMs = 5 * 60_000
    const originalCacheLimit = 64

    async function resolveOriginal(
        albumId: string,
        seq: number,
    ): Promise<{ path: string; mime: string } | null> {
        const key = `${albumId}:${String(seq)}`
        const cached = originalCache.get(key)
        if (cached && cached.expiresAt > Date.now()) {
            return { path: cached.path, mime: cached.mime }
        }
        const response = await requestEngine<ResponseOf<typeof getAssetMediaRoute>>(
            `/albums/${albumId}/assets/${String(seq)}/media`,
        )
        if (!response.ok) {
            return null
        }
        const realPath = await resolveInsideRoot(response.data.root, response.data.path)
        if (!realPath) {
            return null
        }
        const entry = {
            path: realPath,
            mime: response.data.mime || 'application/octet-stream',
            expiresAt: Date.now() + originalCacheTtlMs,
        }
        if (originalCache.size >= originalCacheLimit) {
            const oldest = originalCache.keys().next().value
            if (oldest !== undefined) {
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
                const requested = verified.size ?? 256
                const thumb = await loadThumb(verified.albumId, verified.seq, requested)
                if (!thumb) {
                    return new Response('Not Found', {
                        status: 404,
                        headers: { 'Cache-Control': 'no-store' },
                    })
                }
                return new Response(thumb.buffer, {
                    headers: {
                        'Content-Type': 'image/jpeg',
                        'Cache-Control': thumb.fallback
                            ? 'private, max-age=300'
                            : 'private, max-age=86400, immutable',
                        'Access-Control-Allow-Origin': '*',
                    },
                })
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
                return new Response(preview, {
                    headers: {
                        'Content-Type': 'image/jpeg',
                        'Cache-Control': 'private, max-age=3600',
                        'Access-Control-Allow-Origin': '*',
                    },
                })
            }
            return await streamFileResponse(
                original.path,
                original.mime,
                request,
                'private, max-age=3600',
            )
        } catch {
            return new Response('Not Found', { status: 404 })
        }
    })

    /**
     * 释放控制通道并失败所有挂起请求。
     *
     * @returns 无
     */
    function detachEngine(): void {
        const port = controlPort
        controlPort = null
        port?.close()
        originalCache.clear()
        revisionIndex.clear()
        failPending('引擎已重启')
    }

    /**
     * 挂载引擎只读控制通道。
     *
     * 引擎支持挂载多个 IPC 传输层，这里使用独立端口，不影响渲染层直连通道。
     *
     * @param child 引擎 utilityProcess
     * @returns 无
     */
    function attachEngine(child: Electron.UtilityProcess): void {
        detachEngine()
        const channel = new MessageChannelMain()
        const port = channel.port1
        controlPort = port
        port.on('message', (event) => {
            handleControlMessage(event.data)
        })
        port.start()
        child.postMessage({ kind: 'port' }, [channel.port2])
    }

    return { attachEngine, detachEngine, resolveMediaPath }
}
