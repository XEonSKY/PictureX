import { computed, onBeforeUnmount, onMounted, ref, type ComputedRef, type Ref } from 'vue'
import { buildPath, getAssetThumbnailRoute } from '@picturex/contracts'
import type { PixivIllustDetail, PixivImageUsage, PixivWorkDetail } from '@picturex/contracts'
import { getAssetInfo } from '@picturex/renderer/lib/api/assets'
import { createRequest, requestData } from '@picturex/renderer/lib/api/core'
import { formatBytes } from '@picturex/renderer/lib/format'
import { t } from '@picturex/renderer/lib/i18n'
import { describeIpcError } from '@picturex/renderer/lib/ipc-error'
import { getPixivIllust } from '../../api/pixiv'
import {
    cachedPixivImageUrl,
    forgetPixivImageFailure,
    loadPixivImageUrl,
    pixivImageBytes,
    pixivImageSpeed,
    subscribePixivImagePhase,
} from '../../components/pixiv/pixiv-images'
import { originalFromPixivThumbUrl, upgradePixivThumbUrl } from '../../components/pixiv/pixiv-card'
import { usePixivThumb, type PixivThumbStatus } from '../../components/pixiv/use-pixiv-thumb'

/** 本地页缩略图档位：2048 足够放大查看，又不至于像原图那样吃内存。 */
export const LOCAL_PAGE_SIZE = 2048

/** 当前页图片的来源档位：local 原图、local-thumb 本机缩略图、thumb 网格缩略图、large 1200px 大图、full 上游原图。 */
export type PageQuality = 'local' | 'local-thumb' | 'thumb' | 'large' | 'full'

/** 页面取图只需要的摘要字段。 */
export interface PixivWorkPageSeed {
    /** 上游方形缩略图地址，可缺省 */
    thumbUrl?: string | null
    /** 作品总页数，可缺省 */
    pageCount?: number
}

/** 页面取图组合式函数的注入依赖。 */
export interface UseWorkPagesOptions {
    /** 本地作品详情 */
    detail: Ref<PixivWorkDetail | null>
    /** 列表摘要或首帧种子 */
    seed: Ref<PixivWorkPageSeed | null>
    /** 上游插画详情：收藏状态与原图地址都来自它 */
    online: Ref<PixivIllustDetail | null>
    /** 是否本地模式 */
    offline: Readonly<Ref<boolean>>
    /** 当前作品号 */
    activeIllustId: Ref<string>
    /** 当前页序号（1 起） */
    pageIndex: Ref<number>
    /** 作品总页数 */
    pageCount: Ref<number> | ComputedRef<number>
    /** 换页时重置缩放与平移 */
    resetTransform: () => void
    /** 详情与在线状态都不可用时整件重载 */
    reload: () => Promise<void>
}

/** 页面取图状态与动作。 */
export interface UseWorkPagesResult {
    /** 当前页可展示地址 */
    pageUrl: Ref<string | null>
    /** 当前页地址的档位；null 表示还没有任何图 */
    quality: Ref<PageQuality | null>
    /** 当前页正在取地址 */
    pageLoading: Ref<boolean>
    /** 三级回退全部失败时的原因 */
    failure: Ref<string | null>
    /** 图片解码完成，用于淡入 */
    imageLoaded: Ref<boolean>
    /** 上游详情失败原因 */
    onlineError: Ref<string | null>
    /** 最近一次上游取图的失败原因 */
    imageError: Ref<string | null>
    /** 本地资产文件名缓存：相册:序号 → 文件名 */
    localFileNames: Map<string, string>
    /** 进度环是否出现 */
    ringVisible: ComputedRef<boolean>
    /** 进度环状态 */
    ringStatus: ComputedRef<PixivThumbStatus>
    /** 进度环进度 */
    ringProgress: ComputedRef<number | null>
    /** 是否正在把已显示的缩略图升级到更高清的一档 */
    upgradeActive: ComputedRef<boolean>
    /** 升级下载进度（0..1）；长度未知时为 null */
    upgradeProgress: ComputedRef<number | null>
    /** 升级中的已下载字节文案；没有采样时为空串 */
    upgradeReceivedText: ComputedRef<string>
    /** 正在升级到的目标档位 */
    upgradeTarget: Ref<'original' | 'large' | null>
    /** 下载速度文案 */
    speedText: ComputedRef<string>
    /** 完成淡出标记 */
    ringFading: ComputedRef<boolean>
    /** 背景虚化层样式 */
    backdropStyle: ComputedRef<Record<string, string>>
    /** 确保上游详情已加载 */
    ensureOnline: (force?: boolean, allowOffline?: boolean) => Promise<PixivIllustDetail | null>
    /** 显示指定页 */
    showPage: (page: number) => Promise<void>
    /** 翻到指定页 */
    goToPage: (page: number) => void
    /** 全部回退失败后的重试 */
    retry: () => Promise<void>
    /** 换作品时清空页缓存与失败标记 */
    resetForWork: () => void
    /** 只让在途分页请求失效，不清理已加载的图 */
    invalidatePage: () => void
}

/**
 * 把下载进度换算成界面展示的整数百分比。
 *
 * 四舍五入并夹在 0–100：浮点误差可能给出 100.0000001，界面不能先显示 100% 再换图。
 *
 * @param progress 0..1 的进度；长度未知时为 null
 * @returns 0–100 的整数；进度未知时为 null
 */
export function toUpgradePercent(progress: number | null): number | null {
    if (progress === null || !Number.isFinite(progress)) {
        return null
    }
    return Math.min(100, Math.max(0, Math.round(progress * 100)))
}

/**
 * 选择用于展示的升级进度。
 *
 * 优先用事件里的 0..1 进度；只有字节采样时用「已收 / 总长」换算；
 * 两者都没有就返回 null，界面走不确定态。
 *
 * @param progress 引擎给出的 0..1 进度
 * @param bytes 字节采样
 * @returns 0..1 进度；无法换算时为 null
 */
export function resolveUpgradeProgress(
    progress: number | null,
    bytes: { received: number; total: number | null } | null,
): number | null {
    if (progress !== null && Number.isFinite(progress)) {
        return Math.min(1, Math.max(0, progress))
    }
    if (bytes !== null && bytes.total !== null && bytes.total > 0) {
        return Math.min(1, Math.max(0, bytes.received / bytes.total))
    }
    return null
}

/**
 * 由方形缩略图地址推导 1200px 大图地址。
 *
 * 上游只有方形缩略图与 master1200 两档时，把路径里唯一的 c/尺寸_质量/ 段换成
 * c/1200x1200/、文件名后缀 _square1200 换成 _master1200；有多段 c/ 或换完
 * 没变化的地址一律放弃，交给调用方保留缩略图。
 *
 * @param thumbUrl 上游方形缩略图地址
 * @returns 1200px 大图地址；无法推导时为 null
 */
export function deriveLargeImageUrl(thumbUrl: string | null): string | null {
    if (!thumbUrl) {
        return null
    }
    const sizeSegments = thumbUrl.match(/\/c\/[^/]+\//g)
    if (!sizeSegments || sizeSegments.length !== 1) {
        return null
    }
    const segment = sizeSegments[0] ?? ''
    const next = thumbUrl
        .replace(segment, '/c/1200x1200/')
        .replace(/_square1200(\.[A-Za-z0-9]+)?$/, '_master1200$1')
    return next === thumbUrl ? null : next
}

/**
 * 管理作品分页取图：本地资产、缓存缩略图、上游原图与 1200px 大图逐级回退。
 *
 * 组合式函数只操作 Ref 与内部缓存，不访问组件模板；缩放重置与整件重载由调用方注入。
 *
 * @param options 作品来源与换页钩子
 * @returns 当前页状态、进度环与取图动作
 */
export function useWorkPages(options: UseWorkPagesOptions): UseWorkPagesResult {
    const {
        detail,
        seed,
        online,
        offline,
        activeIllustId,
        pageIndex,
        pageCount,
        resetTransform,
        reload,
    } = options

    /** 当前页可展示地址。 */
    const pageUrl = ref<string | null>(null)
    /** 当前页地址的档位；null 表示还没有任何图。 */
    const quality = ref<PageQuality | null>(null)
    /** 当前页正在取地址。 */
    const pageLoading = ref(false)
    /** 三级回退全部失败时的原因。 */
    const failure = ref<string | null>(null)
    /** 图片解码完成，用于淡入。 */
    const imageLoaded = ref(false)
    /** 上游详情是否已经失败过，避免每翻一页都重试。 */
    let onlineFailed = false
    /** 上游详情在途请求：翻页与打开并行时共用同一个请求，不重复连线。 */
    let onlineTask: Promise<PixivIllustDetail | null> | null = null
    /** 在途请求序号：换作品后的旧请求收尾时不能清掉新请求的句柄。 */
    let onlineTaskSeq = 0
    /** 上游详情失败原因（登录失效 / 网络 / 404），用于提示条与失败说明。 */
    const onlineError = ref<string | null>(null)
    /** 最近一次上游取图的失败原因，由 pixiv.image 事件带回。 */
    const imageError = ref<string | null>(null)

    /** 本地页缓存：页序号 → data URL。 */
    const localPages = new Map<number, string>()
    /** 本地资产签名原图地址缓存：相册:序号 → 地址（不可用时为 null）。 */
    const localOriginals = new Map<string, string | null>()
    /** 缩略图代理缓存：页序号 → 已代理地址。 */
    const thumbPages = new Map<number, string>()
    /** 原图代理缓存：页序号 → 已代理地址。 */
    const remotePages = new Map<number, string>()
    /** 1200px 大图代理缓存：页序号 → 已代理地址。 */
    const largePages = new Map<number, string>()
    /** 当前页请求序号，翻页连点时丢弃过期结果。 */
    let pageToken = 0
    /** 本地资产文件名缓存：相册:序号 → 文件名。 */
    const localFileNames = new Map<string, string>()

    /** 当前正在下载的上游地址：进度环与速度跟随它，而不是网格缩略图。 */
    const activeLoadUrl = ref<string | null>(null)
    /** 当前下载速度（字节/秒）；只在实际收到字节后更新。 */
    const loadSpeed = ref<number | null>(null)
    /** 当前下载的字节采样；总长度未知时也能给出「已下载多少」。 */
    const loadBytes = ref<{ received: number; total: number | null } | null>(null)
    /** 当前原图下载的真实进度（0..1）；长度未知时 null。 */
    const loadProgress = ref<number | null>(null)
    /**
     * 正在升级到的目标档位。
     *
     * 已经先出缩略图、但还在等更高清的一档时标记为 original / large，
     * 底部据此画确定性百分比进度条；没有升级时为 null。
     */
    const upgradeTarget = ref<'original' | 'large' | null>(null)
    /** 速度轮询定时器：字节事件稀疏时也能平滑回落。 */
    let speedTimer: ReturnType<typeof setInterval> | undefined

    /**
     * 刷新下载速度读数。
     *
     * @returns 无
     */
    function updateLoadSpeed(): void {
        loadSpeed.value = pixivImageSpeed(activeLoadUrl.value)
        loadBytes.value = pixivImageBytes(activeLoadUrl.value)
    }

    /**
     * 把上游地址换成签名地址，并记录失败原因。
     *
     * @param raw 上游原始地址
     * @param usage 缓存分区
     * @returns 已代理地址；失败时为 null
     */
    async function signedOrNull(raw: string, usage: PixivImageUsage): Promise<string | null> {
        activeLoadUrl.value = raw
        const cached = cachedPixivImageUrl(raw)
        if (cached) {
            return cached
        }
        const stop = subscribePixivImagePhase(raw, (event) => {
            if (event.phase === 'failed' && event.error) {
                imageError.value = event.error
            }
            loadProgress.value = event.progress
            updateLoadSpeed()
        })
        try {
            return await loadPixivImageUrl(raw, { usage })
        } finally {
            stop()
        }
    }

    /**
     * 当前页的可代理上游地址：作品缓存的分页缩略图优先，首屏再退到网格种子。
     *
     * @returns 上游原始地址；没有可用地址时为 null
     */
    function currentRemoteUrl(): string | null {
        // 本地模式也允许为缺失页临时联网取图：只在本地读不到时才走到这里。
        const entry = detail.value?.pages[pageIndex.value - 1]
        return entry?.thumbUrl ?? (pageIndex.value === 1 ? (seed.value?.thumbUrl ?? null) : null)
    }

    /** 当前页是否真的要联网取图：本机已有该页资产时不画环，也不重复请求。 */
    function needsRemote(): boolean {
        const entry = detail.value?.pages[pageIndex.value - 1]
        const hasLocal = Boolean(entry?.albumId) && entry?.seq !== null && entry?.seq !== undefined
        return !hasLocal && currentRemoteUrl() !== null
    }

    /** 当前页的取图状态：阶段、进度与重试，驱动舞台中央的进度环。 */
    const pageThumb = usePixivThumb({
        localUrl: () => null,
        remoteUrl: () => currentRemoteUrl(),
        usage: () => 'thumb',
        eager: () => true,
        root: () => null,
    })

    /** 环是否出现：只在等待且确实有上游地址可画进度时出现。 */
    const ringVisible = computed<boolean>(
        () => pageUrl.value === null && needsRemote() && pageThumb.ringVisible.value,
    )
    /** 环的状态。 */
    const ringStatus = computed(() => pageThumb.status.value)
    /** 环的进度：原图请求有真实字节进度时优先用它，其次才是缩略图阶段。 */
    const ringProgress = computed<number | null>(() => {
        if (ringStatus.value === 'error') {
            return null
        }
        return loadProgress.value ?? pageThumb.progress.value
    })
    /** 是否正在把已显示的缩略图升级到更高清的一档。 */
    const upgradeActive = computed<boolean>(
        () => pageUrl.value !== null && pageLoading.value && upgradeTarget.value !== null,
    )
    /** 升级下载进度（0..1）；长度未知时为 null，进度条走不确定态。 */
    const upgradeProgress = computed<number | null>(() => {
        if (!upgradeActive.value) {
            return null
        }
        // 事件带进度优先；只有字节采样时按「已收 / 总长」换算成同一个百分比。
        return resolveUpgradeProgress(loadProgress.value, loadBytes.value)
    })
    /** 已下载字节文案：长度未知时至少让用户看到下载在推进。 */
    const upgradeReceivedText = computed<string>(() => {
        if (!upgradeActive.value) {
            return ''
        }
        const bytes = loadBytes.value
        return bytes !== null && bytes.received > 0 ? formatBytes(bytes.received) : ''
    })
    /** 下载速度文案：优先跟当前原图请求，退回缩略图请求；缓存命中时不显示。 */
    const speedText = computed<string>(() => {
        const speed = loadSpeed.value ?? pageThumb.speed.value
        return speed === null || speed <= 0 ? '' : `${formatBytes(speed)}/s`
    })
    /** 完成淡出标记。 */
    const ringFading = computed<boolean>(
        () => ringStatus.value === 'success' && pageUrl.value !== null,
    )
    /** 背景虚化层：用当前图自身做底，没有图时由样式表渐变兜底。 */
    const backdropStyle = computed<Record<string, string>>(() => ({
        backgroundImage: pageUrl.value ? `url("${pageUrl.value}")` : 'none',
    }))

    /**
     * 读取本地页图片。
     *
     * @param albumId 相册 ID
     * @param seq 资产序号
     * @param page 页序号
     * @returns data URL；失败时为 null
     */
    async function readLocalPage(
        albumId: string,
        seq: number,
        page: number,
    ): Promise<string | null> {
        const cached = localPages.get(page)
        if (cached) {
            return cached
        }
        try {
            const result = await requestData<{ data: string | null }>(
                createRequest(
                    'GET',
                    buildPath(getAssetThumbnailRoute, {
                        albumId,
                        seq,
                        size: LOCAL_PAGE_SIZE,
                    }),
                ),
            )
            if (!result.data) {
                return null
            }
            const url = `data:image/jpeg;base64,${result.data}`
            localPages.set(page, url)
            return url
        } catch {
            return null
        }
    }

    /**
     * 读取资产的签名原图地址。
     *
     * @param albumId 相册 ID
     * @param seq 资产序号
     * @returns 原图地址；不可用时为 null
     */
    async function readLocalOriginal(albumId: string, seq: number): Promise<string | null> {
        const key = `${albumId}:${String(seq)}`
        const cached = localOriginals.get(key)
        if (cached !== undefined) {
            return cached
        }
        try {
            const info = await getAssetInfo(albumId, seq)
            if (info.filename) {
                localFileNames.set(key, info.filename)
            }
            const url = info.originalUrl ?? null
            localOriginals.set(key, url)
            return url
        } catch {
            localOriginals.set(key, null)
            return null
        }
    }

    /**
     * 取某一页缩略图时用的上游地址，与 readThumbPage 的选源保持一致。
     *
     * @param page 页序号
     * @returns 上游地址；没有时为 null
     */
    function thumbSourceUrl(page: number): string | null {
        const entry = detail.value?.pages[page - 1]
        return entry?.thumbUrl ?? (page === 1 ? (seed.value?.thumbUrl ?? null) : null)
    }

    /**
     * 取某一页的缩略图代理地址。
     *
     * @param page 页序号
     * @returns 已代理地址；没有可用地址时为 null
     */
    async function readThumbPage(page: number): Promise<string | null> {
        const cached = thumbPages.get(page)
        if (cached) {
            return cached
        }
        const raw = thumbSourceUrl(page)
        if (!raw) {
            return null
        }
        const signed =
            cachedPixivImageUrl(raw) ?? (await loadPixivImageUrl(raw, { usage: 'thumb' }))
        if (!signed) {
            return null
        }
        thumbPages.set(page, signed)
        return signed
    }

    /**
     * 确保上游详情已加载（收藏状态与原图地址都来自它）。
     *
     * @param force 为 true 时忽略上一次失败，重新请求
     * @param allowOffline 为 true 时本地模式也允许补拉缺失分P
     * @returns 上游详情；不可用时为 null
     */
    function ensureOnline(force = false, allowOffline = false): Promise<PixivIllustDetail | null> {
        if (offline.value && !allowOffline) {
            return Promise.resolve(null)
        }
        if (online.value && !force) {
            return Promise.resolve(online.value)
        }
        if (onlineTask) {
            return onlineTask
        }
        if (onlineFailed && !force) {
            return Promise.resolve(null)
        }
        const illustId = activeIllustId.value
        onlineFailed = false
        const taskSeq = (onlineTaskSeq += 1)
        const task = (async () => {
            try {
                const result = await getPixivIllust(illustId)
                // 换作品后回来的旧结果直接丢弃，避免把上一件的收藏状态写到这一件上。
                if (illustId !== activeIllustId.value) {
                    return null
                }
                online.value = result
                onlineError.value = null
                return result
            } catch (caught) {
                if (illustId !== activeIllustId.value) {
                    return null
                }
                onlineFailed = true
                onlineError.value =
                    caught instanceof Error && caught.message.trim() !== ''
                        ? caught.message
                        : t('common.error')
                return null
            } finally {
                // 只清掉自己这一次：换作品后新请求可能已经在途，不能把它的句柄抹掉。
                if (onlineTaskSeq === taskSeq) {
                    onlineTask = null
                }
            }
        })()
        onlineTask = task
        return task
    }

    /**
     * 取上游某一页的原图地址。
     *
     * @param page 页序号
     * @returns 已代理地址；取不到时为 null
     */
    async function readOnlinePage(page: number): Promise<string | null> {
        const entry = detail.value?.pages[page - 1]
        const missingLocal = !entry?.albumId || entry.seq === null
        const cached = remotePages.get(page)
        if (cached) {
            return cached
        }
        // 本地页文件缺失或分P未下载时都允许临时联网补图。
        const info = await ensureOnline(false, missingLocal || offline.value)
        const raw = info?.urls[page - 1] ?? null
        if (raw) {
            let signed = await signedOrNull(raw, 'original')
            if (!signed) {
                forgetPixivImageFailure(raw)
                signed = await signedOrNull(raw, 'thumb')
            }
            if (signed) {
                remotePages.set(page, signed)
                return signed
            }
        }
        // 详情不可用时才按 CDN 规则从缩略图推导，作为最后的兜底。
        const derived = originalFromPixivThumbUrl(thumbSourceUrl(page))
        if (!derived || derived === raw) {
            return null
        }
        const direct = await signedOrNull(derived, 'original')
        if (!direct) {
            return null
        }
        remotePages.set(page, direct)
        return direct
    }

    /**
     * 当前页可以用来推导大图的方形缩略图地址。
     *
     * @param page 页序号
     * @returns 方形缩略图地址；没有时为 null
     */
    function largeSourceUrl(page: number): string | null {
        const pageThumbUrl = thumbSourceUrl(page)
        if (pageThumbUrl !== null && deriveLargeImageUrl(pageThumbUrl) !== null) {
            return pageThumbUrl
        }
        if (page !== 1) {
            return null
        }
        return upgradePixivThumbUrl(detail.value?.remoteThumbUrl ?? seed.value?.thumbUrl ?? null)
    }

    /**
     * 取当前页的 1200px 大图。
     *
     * @param page 页序号
     * @returns 已代理地址；没有可推导地址或代理失败时为 null
     */
    async function readLargePage(page: number): Promise<string | null> {
        const cached = largePages.get(page)
        if (cached) {
            return cached
        }
        const raw = deriveLargeImageUrl(largeSourceUrl(page))
        if (!raw) {
            return null
        }
        const signed = await signedOrNull(raw, 'large')
        if (!signed) {
            return null
        }
        largePages.set(page, signed)
        return signed
    }

    /**
     * 清掉本页候选地址的失败记录。
     *
     * @param page 页序号
     * @returns 无
     */
    function clearPageFailures(page: number): void {
        const candidates = new Set<string>()
        const thumb = thumbSourceUrl(page)
        if (thumb) {
            candidates.add(thumb)
        }
        const square = upgradePixivThumbUrl(
            detail.value?.remoteThumbUrl ?? seed.value?.thumbUrl ?? null,
        )
        if (square) {
            candidates.add(square)
        }
        const original = online.value?.urls[page - 1]
        if (original) {
            candidates.add(original)
        }
        for (const url of candidates) {
            forgetPixivImageFailure(url)
            const large = deriveLargeImageUrl(url)
            if (large) {
                forgetPixivImageFailure(large)
            }
        }
    }

    /**
     * 应用一张新图。
     *
     * @param url 可展示地址
     * @param kind 该地址的来源档位
     * @returns 无
     */
    function applyImage(url: string, kind: PageQuality): void {
        pageUrl.value = url
        quality.value = kind
        failure.value = null
    }

    /**
     * 显示指定页：按「本地 → 缩略图 → 原图 → 1200px 大图」逐级回退。
     *
     * @param page 页序号，1 起
     * @returns 无
     */
    async function showPage(page: number): Promise<void> {
        const token = ++pageToken
        pageIndex.value = page
        resetTransform()
        pageUrl.value = null
        quality.value = null
        imageLoaded.value = false
        failure.value = null
        imageError.value = null
        loadProgress.value = null
        loadSpeed.value = null
        loadBytes.value = null
        activeLoadUrl.value = null
        clearPageFailures(page)
        upgradeTarget.value = null
        pageLoading.value = true
        try {
            // 一级：本机已有该页资产时先立刻出图，再并行升级到原图。
            const entry = detail.value?.pages[page - 1]
            if (entry?.albumId && entry.seq !== null) {
                const local = await readLocalPage(entry.albumId, entry.seq, page)
                if (token !== pageToken) {
                    return
                }
                const full = await readLocalOriginal(entry.albumId, entry.seq)
                if (token !== pageToken) {
                    return
                }
                if (full) {
                    applyImage(full, 'local')
                    return
                }
                if (local) {
                    applyImage(local, 'local-thumb')
                    return
                }
            }
            // 二级：作品缓存里的分页地址 / 网格种子缩略图，先出图再等原图。
            const thumbRaw = thumbSourceUrl(page)
            const thumb = await readThumbPage(page)
            if (token !== pageToken) {
                return
            }
            if (thumb) {
                applyImage(thumb, 'thumb')
            }
            // 三级：上游原图升级；失败时保留二级结果。
            if (pageUrl.value !== null) {
                upgradeTarget.value = 'original'
            }
            const full = await readOnlinePage(page)
            if (token !== pageToken) {
                return
            }
            if (full) {
                applyImage(full, 'full')
                return
            }
            // 四级：由方形缩略图推导 1200px 大图，比网格缩略图清楚得多。
            if (pageUrl.value !== null) {
                upgradeTarget.value = 'large'
            }
            const large = await readLargePage(page)
            if (token !== pageToken) {
                return
            }
            const thumbIsSmall =
                thumb === null || (thumbRaw !== null && deriveLargeImageUrl(thumbRaw) !== null)
            if (large && thumbIsSmall) {
                applyImage(large, 'large')
                return
            }
            if (!thumb) {
                failure.value =
                    onlineError.value ?? imageError.value ?? t('pixiv.viewer.pageMissingHint')
            }
        } catch (caught) {
            if (token === pageToken) {
                failure.value = describeIpcError(caught, t('common.error'))
            }
        } finally {
            if (token === pageToken) {
                pageLoading.value = false
                upgradeTarget.value = null
                loadProgress.value = null
            }
        }
    }

    /**
     * 翻到指定页。
     *
     * @param page 目标页序号
     * @returns 无
     */
    function goToPage(page: number): void {
        const target = Math.min(pageCount.value, Math.max(1, page))
        if (target === pageIndex.value && pageUrl.value !== null) {
            return
        }
        void showPage(target)
    }

    /**
     * 全部回退失败后的重试：清掉失败标记与代理缓存重新取一次。
     *
     * @returns 无
     */
    async function retry(): Promise<void> {
        if (!detail.value && !online.value) {
            await reload()
            return
        }
        remotePages.clear()
        largePages.clear()
        onlineFailed = false
        onlineTask = null
        onlineError.value = null
        imageError.value = null
        const fullUrl = online.value?.urls[pageIndex.value - 1]
        if (fullUrl) {
            forgetPixivImageFailure(fullUrl)
        }
        const raw = currentRemoteUrl()
        if (raw) {
            forgetPixivImageFailure(raw)
            const large = deriveLargeImageUrl(raw)
            if (large) {
                forgetPixivImageFailure(large)
            }
        }
        online.value = null
        await showPage(pageIndex.value)
    }

    /**
     * 让在途分页请求失效：切到队列里的另一件时先断开旧请求的结果。
     *
     * @returns 无
     */
    function invalidatePage(): void {
        pageToken += 1
    }

    /**
     * 换作品时清空页缓存、失败标记与在途句柄。
     *
     * @returns 无
     */
    function resetForWork(): void {
        pageToken += 1
        localPages.clear()
        thumbPages.clear()
        remotePages.clear()
        largePages.clear()
        onlineFailed = false
        onlineTask = null
        onlineTaskSeq += 1
        onlineError.value = null
        imageError.value = null
        pageUrl.value = null
        quality.value = null
        imageLoaded.value = false
        failure.value = null
        upgradeTarget.value = null
        loadProgress.value = null
        loadSpeed.value = null
        loadBytes.value = null
    }

    onMounted(() => {
        // 下载速度只在真正下载时每 300ms 读一次采样，其余时间保持上一次读数。
        speedTimer = setInterval(() => {
            if (pageLoading.value) {
                updateLoadSpeed()
            }
        }, 300)
    })

    onBeforeUnmount(() => {
        if (speedTimer !== undefined) {
            clearInterval(speedTimer)
            speedTimer = undefined
        }
    })

    return {
        pageUrl,
        quality,
        pageLoading,
        failure,
        imageLoaded,
        onlineError,
        imageError,
        localFileNames,
        ringVisible,
        ringStatus,
        ringProgress,
        upgradeActive,
        upgradeProgress,
        upgradeReceivedText,
        upgradeTarget,
        speedText,
        ringFading,
        backdropStyle,
        ensureOnline,
        showPage,
        goToPage,
        retry,
        resetForWork,
        invalidatePage,
    }
}
