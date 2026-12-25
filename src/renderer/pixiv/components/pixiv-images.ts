import type { PixivImageEvent, PixivImagePhase, PixivImageUsage } from '../../contracts'
import { cachePixivImage } from '../api/pixiv'
import { describeIpcError } from '../../util/ipc-error'

/**
 * Pixiv 图片代理缓存。
 *
 * 上游 pximg 地址不能直接放进 img src（浏览器子进程没有代理与 Referer），
 * 必须先经 `POST /pixiv/image` 换成落盘的签名地址。代理结果在磁盘上已经是
 * 缓存文件，这里再做一层内存映射：同一地址只换一次签名，列表反复挂载也
 * 不会重复请求。
 *
 * 同一地址的同一次解析只发一个请求，结果与阶段共享给所有订阅者：
 * 进度环据此显示真实阶段，绝不用定时器凑百分比。
 */

/** 一次成功解析的结果：签名地址与是否来自本地缓存。 */
export interface PixivImageResolved {
    /** 可直接展示的签名地址 */
    url: string
    /** 是否命中本地/内存缓存（没有发生上游下载） */
    cached: boolean
}

/** 缓存键：同一上游地址在不同用途分区下互不串用。 */
function partitionKey(url: string, usage: PixivImageUsage): string {
    return `${usage}\u0000${url}`
}

/** 已解析的签名地址：分区键 → 本机可展示地址与缓存命中标记。 */
const resolvedUrls = new Map<string, PixivImageResolved>()

/** 在途解析请求及其取消句柄，避免同一分区并发重复联网。 */
interface PendingImageRequest {
    /** 共享请求结果 */
    readonly promise: Promise<PixivImageResolved | null>
    /** 清理缓存时用于中止在途请求 */
    readonly controller: AbortController
}

/** 正在进行的解析请求：分区键 → 共享请求。 */
const pendingRequests = new Map<string, PendingImageRequest>()

/** 解析失败的地址与失败时刻：只压制短时间内的重复重试，过期后允许再试。 */
const failedUrls = new Map<string, number>()

/**
 * 失败地址的冷却时长。
 *
 * 上游抖动或代理被压满时的一次失败不该让这张图本会话内永久空白；
 * 冷却后允许重试，翻页、重新打开查看器都能自愈。
 */
const failedUrlTtlMs = 60_000

/** 每次解析的阶段快照：上游地址 → 最近一次阶段。 */
const phaseByUrl = new Map<string, PixivImagePhase>()

/** 每次解析的字节进度：上游地址 → 0..1；无可信长度时缺省。 */
const progressByUrl = new Map<string, number>()

/** 最近一次字节采样：上游地址 → 已收字节、总字节与采样时间。 */
const bytesByUrl = new Map<string, { received: number; total: number | null; at: number }>()

/** 平滑后的下载速度（字节/秒）：上游地址 → 速度。 */
const speedByUrl = new Map<string, number>()

/** 单图作用域到上游地址的映射：引擎进度事件按 scope 精确回投。 */
const urlByScope = new Map<string, string>()

/** 引擎图片事件桥是否已安装。 */
let imageEventBridgeInstalled = false

/** 阶段订阅者：上游地址 → 回调集合。 */
const phaseListeners = new Map<string, Set<(event: PixivImageEvent) => void>>()

/** 事件序号：引擎事件带单调序号，这里自增以保持同一形状。 */
let eventSeq = 0

/** 各内存映射的条目上限：长期浏览大量作品时避免无界增长（PIX-19）。 */
const MAX_URL_CACHE = 2000

/**
 * 把 Map 裁剪到上限，按插入顺序淘汰最旧项。
 *
 * @param map 目标映射
 * @param maxSize 上限
 * @returns 无
 */
function trimMap<K, V>(map: Map<K, V>, maxSize: number = MAX_URL_CACHE): void {
    while (map.size > maxSize) {
        const oldest = map.keys().next().value
        if (oldest === undefined) {
            break
        }
        map.delete(oldest)
    }
}

/**
 * 读取已解析好的签名地址。
 *
 * @param url 上游图片地址
 * @returns 可直接展示的地址；尚未解析时为 null
 */
export function cachedPixivImageUrl(
    url: string | null | undefined,
    usage: PixivImageUsage = 'thumb',
): string | null {
    if (!url) {
        return null
    }
    return resolvedUrls.get(partitionKey(url, usage))?.url ?? null
}

/**
 * 判断某个地址是否已经解析失败。
 *
 * @param url 上游图片地址
 * @returns 失败过时为 true
 */
export function isPixivImageFailed(
    url: string | null | undefined,
    usage: PixivImageUsage = 'thumb',
): boolean {
    if (!url) {
        return false
    }
    const key = partitionKey(url, usage)
    const failedAt = failedUrls.get(key)
    if (failedAt === undefined) {
        return false
    }
    if (Date.now() - failedAt < failedUrlTtlMs) {
        return true
    }
    failedUrls.delete(key)
    phaseByUrl.delete(url)
    return false
}

/**
 * 读取某个地址最近一次解析的阶段。
 *
 * @param url 上游图片地址
 * @returns 阶段；从未解析过时为 null
 */
export function pixivImagePhase(url: string | null | undefined): PixivImagePhase | null {
    return url ? (phaseByUrl.get(url) ?? null) : null
}

/**
 * 清除失败黑名单，让失败过的地址可以重新解析。
 *
 * @param url 上游图片地址
 * @returns 无
 */
export function forgetPixivImageFailure(url: string): void {
    const suffix = `\u0000${url}`
    for (const key of [...failedUrls.keys()]) {
        if (key.endsWith(suffix)) {
            failedUrls.delete(key)
        }
    }
}

/**
 * 订阅某个地址的阶段变化。
 *
 * @param url 上游图片地址
 * @param listener 阶段回调
 * @returns 取消订阅函数
 */
export function subscribePixivImagePhase(
    url: string,
    listener: (event: PixivImageEvent) => void,
): () => void {
    const listeners = phaseListeners.get(url) ?? new Set()
    listeners.add(listener)
    phaseListeners.set(url, listeners)
    return () => {
        listeners.delete(listener)
        if (listeners.size === 0) {
            phaseListeners.delete(url)
        }
    }
}

/**
 * 广播一次阶段跃迁。
 *
 * @param url 上游图片地址
 * @param phase 目标阶段
 * @param progress 0..1 的进度；不可知时为 null
 * @param error 失败原因
 * @returns 无
 */
function emitPhase(
    url: string,
    phase: PixivImagePhase,
    progress: number | null = null,
    error?: string,
    bytesReceived?: number,
    bytesTotal?: number | null,
): void {
    phaseByUrl.set(url, phase)
    trimMap(phaseByUrl)
    if (progress === null) {
        progressByUrl.delete(url)
    } else {
        progressByUrl.set(url, progress)
        trimMap(progressByUrl)
    }
    const at = Date.now()
    if (bytesReceived !== undefined) {
        const previous = bytesByUrl.get(url)
        const receivedDelta = previous ? bytesReceived - previous.received : 0
        const elapsed = previous ? at - previous.at : 0
        const instant = elapsed > 0 ? (receivedDelta * 1000) / elapsed : 0
        if (instant > 0) {
            const smoothed = speedByUrl.get(url) ?? instant
            speedByUrl.set(url, smoothed * 0.7 + instant * 0.3)
            trimMap(speedByUrl)
        }
        bytesByUrl.set(url, { received: bytesReceived, total: bytesTotal ?? null, at })
        trimMap(bytesByUrl)
    }
    const listeners = phaseListeners.get(url)
    if (!listeners || listeners.size === 0) {
        return
    }
    eventSeq += 1
    const event: PixivImageEvent = {
        type: 'pixiv.image',
        seq: eventSeq,
        scope: 'renderer',
        cacheKey: url,
        phase,
        progress,
        ...(error === undefined ? {} : { error }),
        ...(bytesReceived === undefined ? {} : { bytesReceived }),
        ...(bytesTotal === undefined ? {} : { bytesTotal }),
        at,
    }
    for (const listener of [...listeners]) {
        listener(event)
    }
}

/**
 * 读取某张在线图当前的下载速度。
 *
 * @param url 上游图片地址
 * @returns 字节/秒；尚未收到字节或已清理时为 null
 */
export function pixivImageSpeed(url: string | null | undefined): number | null {
    return url ? (speedByUrl.get(url) ?? null) : null
}

/**
 * 读取某张在线图最近一次字节采样。
 *
 * @param url 上游图片地址
 * @returns 已收字节与总字节；尚无采样时为 null
 */
export function pixivImageBytes(
    url: string | null | undefined,
): { received: number; total: number | null } | null {
    const value = url ? bytesByUrl.get(url) : undefined
    return value ? { received: value.received, total: value.total } : null
}

/**
 * 为一次取图生成稳定的单图作用域。
 *
 * 后端事件只回传 scope，不回传完整 URL；用 FNV-1a 把地址与用途压成短键，
 * 同一地址在列表与查看器里会落到同一作用域，进度可共享。
 *
 * @param url 上游图片地址
 * @param usage 缓存分区
 * @returns 作用域 ID
 */
function scopeFor(url: string, usage: string): string {
    let hash = 0x811c9dc5
    for (let index = 0; index < url.length; index += 1) {
        hash ^= url.charCodeAt(index)
        hash = Math.imul(hash, 0x01000193)
    }
    return `pixiv-image:${usage}:${(hash >>> 0).toString(16)}`
}

/**
 * 安装引擎图片事件桥。
 *
 * 桌面端通过 preload 的 engine.onEvent 接收；Web 端没有引擎事件时保持静默，
 * 前端仍可用阶段轮询兜底。
 *
 * @returns 无
 */
function installImageEventBridge(): void {
    if (imageEventBridgeInstalled || typeof window === 'undefined') {
        return
    }
    imageEventBridgeInstalled = true
    try {
        window.picturex.engine.onEvent((event) => {
            if (event.type !== 'pixiv.image') {
                return
            }
            const url = urlByScope.get(event.scope)
            if (!url) {
                return
            }
            emitPhase(
                url,
                event.phase,
                event.progress,
                event.error,
                event.bytesReceived,
                event.bytesTotal,
            )
        })
    } catch {
        // 旧壳或测试环境没有 onEvent：保留 synth 阶段，不影响取图。
    }
}

/**
 * 解析上游图片地址为签名地址。
 *
 * 结果与失败都进内存缓存：列表滚动时同一个封面只会请求一次。
 * 阶段依次为 resolving → fetching → decoding → done/failed，供进度环消费。
 *
 * @param url 上游图片地址
 * @param options 缓存分区与是否跳过缓存强制重取
 * @returns 签名地址；失败时为 null
 */
/**
 * 解析上游图片地址为签名地址，并保留是否命中缓存的标记。
 *
 * 查看器据此区分「本地已有原图」与「需要下载」：缓存命中时不进入升级流程。
 *
 * @param url 上游图片地址
 * @param options 缓存分区与是否跳过缓存强制重取
 * @returns 签名地址与缓存命中标记；失败时为 null
 */
export function loadResolvedPixivImage(
    url: string,
    options: { usage?: PixivImageUsage; refresh?: boolean } = {},
): Promise<PixivImageResolved | null> {
    const usage = options.usage ?? 'thumb'
    const refresh = options.refresh === true
    installImageEventBridge()
    const scope = scopeFor(url, usage)
    const key = partitionKey(url, usage)
    urlByScope.set(scope, url)
    trimMap(urlByScope)
    if (refresh) {
        failedUrls.delete(key)
        resolvedUrls.delete(key)
    } else {
        const cached = resolvedUrls.get(key)
        if (cached) {
            emitPhase(url, 'done', 1)
            return Promise.resolve(cached)
        }
        if (isPixivImageFailed(url, usage)) {
            return Promise.resolve(null)
        }
        const pending = pendingRequests.get(key)
        if (pending) {
            return pending.promise
        }
    }
    bytesByUrl.delete(url)
    speedByUrl.delete(url)
    emitPhase(url, 'resolving')
    // 引擎会持续推送 fetching 的字节进度；这里保留一个短延时兜底，
    // 让尚未收到首块字节时也能显示不确定态。
    const fetchingTimer = globalThis.setTimeout(() => {
        if (phaseByUrl.get(url) === 'resolving') {
            emitPhase(url, 'fetching', progressByUrl.get(url) ?? null)
        }
    }, FETCHING_HINT_MS)
    const controller = new AbortController()
    /** 本次请求 Promise 的引用，供收尾时确认仍是登记在案的那一个。 */
    const currentRequest: { promise: Promise<PixivImageResolved | null> | null } = {
        promise: null,
    }
    let slotHeld = false
    /**
     * 当前请求是否仍是登记在案的那一个。
     *
     * refresh 会用新请求替换旧登记；旧请求收尾时不能删掉新登记，也不应把
     * 过期结果写回缓存（否则会覆盖新请求的结果）。
     */
    const isCurrent = (): boolean =>
        currentRequest.promise !== null &&
        pendingRequests.get(key)?.promise === currentRequest.promise
    const request = acquireFetchSlot(usage === 'original', controller.signal)
        .then(() => {
            slotHeld = true
            return cachePixivImage({ url, usage, refresh, scope }, { signal: controller.signal })
        })
        .then((result) => {
            globalThis.clearTimeout(fetchingTimer)
            if (!isCurrent()) {
                return null
            }
            emitPhase(url, 'decoding', 1)
            const resolved: PixivImageResolved = {
                url: result.url,
                cached: result.cached === true,
            }
            resolvedUrls.set(key, resolved)
            trimMap(resolvedUrls)
            return resolved
        })
        .catch((caught: unknown) => {
            globalThis.clearTimeout(fetchingTimer)
            if (isCurrent()) {
                failedUrls.set(key, Date.now())
                trimMap(failedUrls)
                emitPhase(url, 'failed', null, describeIpcError(caught, 'fetch failed'))
            }
            return null
        })
        .finally(() => {
            globalThis.clearTimeout(fetchingTimer)
            if (slotHeld) {
                releaseFetchSlot()
            }
            if (isCurrent()) {
                pendingRequests.delete(key)
            }
            // 请求已收尾：作用域映射不再需要，清掉避免只增不减（PIX-19）。
            if (!pendingRequests.has(key)) {
                urlByScope.delete(scope)
            }
        })
    currentRequest.promise = request
    if (refresh) {
        const previous = pendingRequests.get(key)
        if (previous) {
            previous.controller.abort()
        }
    }
    pendingRequests.set(key, { promise: request, controller })
    return request
}

/**
 * 解析上游图片地址为签名地址。
 *
 * 结果与失败都进内存缓存：列表滚动时同一个封面只会请求一次。
 * 阶段依次为 resolving → fetching → decoding → done/failed，供进度环消费。
 *
 * @param url 上游图片地址
 * @param options 缓存分区与是否跳过缓存强制重取
 * @returns 签名地址；失败时为 null
 */
export function loadPixivImageUrl(
    url: string,
    options: { usage?: PixivImageUsage; refresh?: boolean } = {},
): Promise<string | null> {
    return loadResolvedPixivImage(url, options).then((result) => result?.url ?? null)
}

/** 从「已发出请求」到「显示不确定态收字节」的推测窗口。 */
const FETCHING_HINT_MS = 180

/**
 * 同时在途的上游取图上限。
 *
 * 长列表一屏就能挂出几十张封面，不限流时全部同时打到 pximg，每个请求都要排队等代理，
 * 进度环于是长期挂着且来回闪烁。串行度保持在个位数，先出图的那几张先完成。
 */
const maxConcurrentFetches = 4

/** 当前在途请求数。 */
let activeFetches = 0

/** 等待空闲槽位的排队项：支持中途取消，避免清缓存后排队请求永不结算。 */
interface FetchWaiter {
    /** 优先插队（查看器原图） */
    readonly urgent: boolean
    /** 拿到槽位 */
    readonly grant: () => void
    /** 取消排队 */
    readonly cancel: () => void
}

/** 等待空闲槽位的排队回调。 */
const fetchWaiters: FetchWaiter[] = []

/**
 * 申请一个取图槽位。
 *
 * 查看器里的原图走优先道：排队时插到网格封面之前，用户正在看的那一张不该垫在
 * 几十张列表封面后面。等待期间信号中止会立即退出队列并拒绝。
 *
 * @param urgent 是否优先
 * @param signal 取消信号
 * @returns 拿到槽位时兑现
 */
function acquireFetchSlot(urgent: boolean, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
        return Promise.reject(new DOMException('已取消', 'AbortError'))
    }
    if (activeFetches < maxConcurrentFetches) {
        activeFetches += 1
        return Promise.resolve()
    }
    return new Promise<void>((resolve, reject) => {
        const onAbort = (): void => {
            const index = fetchWaiters.indexOf(waiter)
            if (index >= 0) {
                fetchWaiters.splice(index, 1)
            }
            reject(new DOMException('已取消', 'AbortError'))
        }
        const waiter: FetchWaiter = {
            urgent,
            grant: () => {
                signal?.removeEventListener('abort', onAbort)
                activeFetches += 1
                resolve()
            },
            cancel: onAbort,
        }
        signal?.addEventListener('abort', onAbort, { once: true })
        if (urgent) {
            fetchWaiters.unshift(waiter)
            return
        }
        fetchWaiters.push(waiter)
    })
}

/**
 * 释放取图槽位并唤醒下一个等待者。
 *
 * @returns 无
 */
function releaseFetchSlot(): void {
    activeFetches = Math.max(0, activeFetches - 1)
    const next = fetchWaiters.shift()
    if (next) {
        next.grant()
    }
}

/**
 * 清空缓存。
 *
 * 数据目录或登录状态变化后签名地址可能失效，登录切换时调用一次即可。
 *
 * @returns 无
 */
export function clearPixivImageCache(): void {
    // 先中止在途请求并结算排队者，再清映射：旧请求收尾时身份校验失败，不会再回写缓存。
    for (const pending of pendingRequests.values()) {
        pending.controller.abort()
    }
    while (fetchWaiters.length > 0) {
        fetchWaiters.shift()?.cancel()
    }
    resolvedUrls.clear()
    pendingRequests.clear()
    failedUrls.clear()
    phaseByUrl.clear()
    progressByUrl.clear()
    bytesByUrl.clear()
    speedByUrl.clear()
    urlByScope.clear()
    phaseListeners.clear()
}
