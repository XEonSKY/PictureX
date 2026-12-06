import type { PixivImageEvent, PixivImagePhase, PixivImageUsage } from '@picturex/contracts'
import { cachePixivImage } from '../../api/pixiv'
import { describeIpcError } from '@picturex/renderer/lib/ipc-error'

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

/** 已解析的签名地址：上游地址 → 本机可展示地址。 */
const resolvedUrls = new Map<string, string>()

/** 正在进行的解析请求，避免同一地址并发重复联网。 */
const pendingRequests = new Map<string, Promise<string | null>>()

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

/** 阶段订阅者：上游地址 → 回调集合。 */
const phaseListeners = new Map<string, Set<(event: PixivImageEvent) => void>>()

/** 事件序号：引擎事件带单调序号，这里自增以保持同一形状。 */
let eventSeq = 0

/**
 * 读取已解析好的签名地址。
 *
 * @param url 上游图片地址
 * @returns 可直接展示的地址；尚未解析时为 null
 */
export function cachedPixivImageUrl(url: string | null | undefined): string | null {
    if (!url) {
        return null
    }
    return resolvedUrls.get(url) ?? null
}

/**
 * 判断某个地址是否已经解析失败。
 *
 * @param url 上游图片地址
 * @returns 失败过时为 true
 */
export function isPixivImageFailed(url: string | null | undefined): boolean {
    if (!url) {
        return false
    }
    const failedAt = failedUrls.get(url)
    if (failedAt === undefined) {
        return false
    }
    if (Date.now() - failedAt < failedUrlTtlMs) {
        return true
    }
    failedUrls.delete(url)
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
    failedUrls.delete(url)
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
): void {
    phaseByUrl.set(url, phase)
    if (progress === null) {
        progressByUrl.delete(url)
    } else {
        progressByUrl.set(url, progress)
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
        at: Date.now(),
    }
    for (const listener of [...listeners]) {
        listener(event)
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
export function loadPixivImageUrl(
    url: string,
    options: { usage?: PixivImageUsage; refresh?: boolean } = {},
): Promise<string | null> {
    const usage = options.usage ?? 'thumb'
    const refresh = options.refresh === true
    if (refresh) {
        failedUrls.delete(url)
        resolvedUrls.delete(url)
    } else {
        const cached = resolvedUrls.get(url)
        if (cached) {
            emitPhase(url, 'done', 1)
            return Promise.resolve(cached)
        }
        if (isPixivImageFailed(url)) {
            return Promise.resolve(null)
        }
        const pending = pendingRequests.get(url)
        if (pending) {
            return pending
        }
    }
    emitPhase(url, 'resolving')
    // 引擎只在收到首字节后回报 downloading；落盘后回报 decoding，因此在这两个阶段之间
    // 用不确定态表达「还在收字节」，进度条不会假装知道百分比。
    const fetchingTimer = globalThis.setTimeout(() => {
        if (phaseByUrl.get(url) === 'resolving') {
            emitPhase(url, 'fetching', progressByUrl.get(url) ?? null)
        }
    }, FETCHING_HINT_MS)
    const request = acquireFetchSlot(usage === 'original')
        .then(() => cachePixivImage({ url, usage, refresh }))
        .then((result) => {
            globalThis.clearTimeout(fetchingTimer)
            emitPhase(url, 'decoding', 1)
            resolvedUrls.set(url, result.url)
            return result.url
        })
        .catch((caught: unknown) => {
            globalThis.clearTimeout(fetchingTimer)
            failedUrls.set(url, Date.now())
            emitPhase(url, 'failed', null, describeIpcError(caught, 'fetch failed'))
            return null
        })
        .finally(() => {
            releaseFetchSlot()
            pendingRequests.delete(url)
        })
    pendingRequests.set(url, request)
    return request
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

/** 等待空闲槽位的排队回调。 */
const fetchWaiters: (() => void)[] = []

/**
 * 申请一个取图槽位。
 *
 * 查看器里的原图走优先道：排队时插到网格封面之前，用户正在看的那一张不该垫在
 * 几十张列表封面后面。
 *
 * @param urgent 是否优先
 * @returns 拿到槽位时兑现
 */
function acquireFetchSlot(urgent: boolean): Promise<void> {
    if (activeFetches < maxConcurrentFetches) {
        activeFetches += 1
        return Promise.resolve()
    }
    return new Promise<void>((resolve) => {
        const waiter = (): void => {
            activeFetches += 1
            resolve()
        }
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
        next()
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
    resolvedUrls.clear()
    pendingRequests.clear()
    failedUrls.clear()
    phaseByUrl.clear()
    progressByUrl.clear()
    phaseListeners.clear()
}
