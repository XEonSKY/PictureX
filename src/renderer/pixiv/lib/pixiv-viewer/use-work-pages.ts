import { computed, onBeforeUnmount, onMounted, ref, type ComputedRef, type Ref } from 'vue'
import { getAssetThumbnailRoute } from '../../../contracts/commands'
import type { PixivIllustDetail, PixivImageUsage, PixivWorkDetail } from '../../../contracts'
import { getAssetInfo } from '../../../util/api/assets'
import { createRequest, requestData } from '../../../util/api/core'
import { formatBytes } from '../../../util/format'
import { t } from '../../../util/i18n'
import { thumbLargeSize } from '../../../contracts/thumbnail-sizes'
import { describeIpcError } from '../../../util/ipc-error'
import { getPixivIllust } from '../../api/pixiv'
import {
    cachedPixivImageUrl,
    forgetPixivImageFailure,
    loadResolvedPixivImage,
    pixivImageBytes,
    pixivImageSpeed,
    subscribePixivImagePhase,
    type PixivImageResolved,
} from '../../components/pixiv-images'
import { originalFromPixivThumbUrl, upgradePixivThumbUrl } from '../../components/pixiv-card'
import type { PixivThumbStatus } from '../../components/use-pixiv-thumb'

/** 本地页缩略图档位：使用与 Pixiv 大图一致的 1200 档。 */
const LOCAL_PAGE_SIZE = thumbLargeSize

/**
 * 远程原图较大的判定阈值（像素数）。
 *
 * 超过约 1600 万像素（如 4000×4000）时，原图下载与解码都明显偏慢：
 * 查看器据此改为先加载 1200px 大图，再在后台加载原图并替换。
 */
const HEAVY_REMOTE_IMAGE_PIXELS = 16_000_000

/** 当前页图片的来源档位：local 原图、local-thumb 本机缩略图、thumb 网格缩略图、large 1200px 大图、full 上游原图。 */
type PageQuality = 'local' | 'local-thumb' | 'thumb' | 'large' | 'full'

/** 页面取图只需要的摘要字段。 */
interface PixivWorkPageSeed {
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
    /** 是否正在把已显示的图升级到更高清的一档 */
    upgradeActive: ComputedRef<boolean>
    /** 升级下载进度（0..1）；长度未知时为 null */
    upgradeProgress: ComputedRef<number | null>
    /** 升级中的已下载字节文案；没有采样时为空串 */
    upgradeReceivedText: ComputedRef<string>
    /** 当前是否只显示临时缩略图占位、仍在等待原图 */
    placeholderActive: ComputedRef<boolean>
    /** 占位阶段的原始原图下载进度（0..1）；长度未知时为 null */
    placeholderProgress: ComputedRef<number | null>
    /** 占位阶段的已下载字节文案；没有采样时为空串 */
    placeholderReceivedText: ComputedRef<string>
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
    /** 当前展示图加载失败时回退本机缩略图 */
    handleImageError: () => void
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
 * 把路径里唯一的 c/尺寸_质量/ 段换成 c/1200x1200/、文件名后缀 _square1200
 * 换成 _master1200；已经是 1200 档时原样返回，有多段 c/ 的地址放弃。
 *
 * @param thumbUrl 上游方形缩略图地址
 * @returns 1200px 大图地址；无法推导时为 null
 */
function deriveLargeImageUrl(thumbUrl: string | null): string | null {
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
    return next
}

/**
 * 判断远程原图是否属于「过大」：像素数超过阈值时先展示 1200px 大图。
 *
 * @param info 上游插画详情；尺寸未知时视为不超大
 * @returns 是否应当先加载大图
 */
function isHeavyRemoteImage(info: PixivIllustDetail | null): boolean {
    if (!info || info.width === null || info.height === null) {
        return false
    }
    return info.width * info.height >= HEAVY_REMOTE_IMAGE_PIXELS
}

/**
 * 管理作品分页取图：本地资产、本地/磁盘缓存、上游原图与 1200px 大图逐级回退。
 *
 * 组合式函数只操作 Ref 与内部缓存，不访问组件模板；缩放重置与整件重载由调用方注入。
 * 远程图片的取图顺序已调整：
 * 1. 原图已在内存/磁盘缓存中时直接展示原图，不再走缩略图与升级进度；
 * 2. 原图过大（像素数超过阈值）时先加载 1200px 大图，后台继续加载原图并替换；
 * 3. 其余情况直接等待原图，失败再回退大图与缩略图。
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

    /** 本地页缓存：页序号 → 临时可展示地址。 */
    const localPages = new Map<number, string>()
    /** 本地页由字节生成的 object URL，切换作品/卸载时统一释放。 */
    const localPageObjectUrls = new Set<string>()
    /** 本地资产签名原图地址缓存：相册:序号 → 地址（不可用时为 null）。 */
    const localOriginals = new Map<string, string | null>()
    /** 缩略图代理缓存：页序号 → 已代理地址。 */
    const thumbPages = new Map<number, string>()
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
     * 已经先出图（大图或缩略图）、但还在等更高清的一档时标记为 original / large，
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
     * 当前页是否有远程取图候选（用于决定是否显示进度环）。
     *
     * @param page 页序号
     * @returns 存在可代理地址时为 true
     */
    function hasRemoteCandidate(page: number): boolean {
        const entry = detail.value?.pages[page - 1]
        if (entry?.thumbUrl) {
            return true
        }
        if (page === 1 && seed.value?.thumbUrl) {
            return true
        }
        return Boolean(online.value?.urls[page - 1])
    }

    /** 当前页的取图状态：阶段、进度与重试，驱动舞台中央的进度环。 */
    const ringVisible = computed<boolean>(
        () => pageUrl.value === null && pageLoading.value && hasRemoteCandidate(pageIndex.value),
    )
    /** 环的状态。 */
    const ringStatus = computed<PixivThumbStatus>(() =>
        pageLoading.value ? 'loading' : failure.value !== null ? 'error' : 'success',
    )
    /** 环的进度：原图请求的真实字节进度；长度未知时为 null。 */
    const ringProgress = computed<number | null>(() =>
        ringStatus.value === 'error' ? null : loadProgress.value,
    )
    /** 是否正在把已显示的图升级到更高清的一档。 */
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
    const downloadReceivedText = computed<string>(() => {
        const bytes = loadBytes.value
        return bytes !== null && bytes.received > 0 ? formatBytes(bytes.received) : ''
    })
    /** 升级阶段的已下载字节文案。 */
    const upgradeReceivedText = computed<string>(() =>
        upgradeActive.value ? downloadReceivedText.value : '',
    )
    /**
     * 是否只用临时缩略图占位：缩略图已上屏但更高清的原图仍在下载。
     *
     * 正常原图请求直接等待时不显示占位图，由舞台中央的进度环负责；
     * 这里只处理「已有临时占位图」且尚未升级到原图/大图的窗口。
     */
    const placeholderActive = computed<boolean>(
        () =>
            pageUrl.value !== null &&
            pageLoading.value &&
            quality.value === 'thumb' &&
            upgradeTarget.value === null,
    )
    /** 占位阶段原图下载进度（0..1）；长度未知时为 null。 */
    const placeholderProgress = computed<number | null>(() =>
        placeholderActive.value
            ? resolveUpgradeProgress(loadProgress.value, loadBytes.value)
            : null,
    )
    /** 占位阶段已下载字节文案。 */
    const placeholderReceivedText = computed<string>(() =>
        placeholderActive.value ? downloadReceivedText.value : '',
    )
    /** 下载速度文案：跟随当前原图请求；缓存命中时不显示。 */
    const speedText = computed<string>(() => {
        const speed = loadSpeed.value
        return speed === null || speed <= 0 ? '' : `${formatBytes(speed)}/s`
    })
    /** 完成淡出标记：进度环只在加载阶段出现，这里保持否，避免额外动画状态。 */
    const ringFading = computed<boolean>(() => false)
    /** 背景虚化层：用当前图自身做底，没有图时由样式表渐变兜底。 */
    const backdropStyle = computed<Record<string, string>>(() => ({
        backgroundImage: pageUrl.value ? `url("${pageUrl.value}")` : 'none',
    }))

    /**
     * 释放本地页临时地址。
     *
     * @returns 无
     */
    function releaseLocalPageUrls(): void {
        for (const url of localPageObjectUrls) {
            URL.revokeObjectURL(url)
        }
        localPageObjectUrls.clear()
    }

    /**
     * 把缩略图路由返回的字节规整成 Blob 可用的视图。
     *
     * @param value 路由返回值
     * @returns 字节视图；不可用时为 null
     */
    function normalizeLocalPageBytes(value: unknown): Uint8Array | null {
        if (value instanceof Uint8Array) {
            return value
        }
        if (value instanceof ArrayBuffer) {
            return new Uint8Array(value)
        }
        if (Array.isArray(value) && value.every((item) => typeof item === 'number')) {
            return Uint8Array.from(value as number[])
        }
        return null
    }

    /**
     * 读取本地页图片。
     *
     * 路由返回编码后的 WebP 字节，这里换成 Blob 临时地址供 <img> 直接显示；
     * 旧版按 base64 `data` 字段读取的写法已与缩略图路由契约不一致。
     *
     * @param albumId 相册 ID
     * @param seq 资产序号
     * @param page 页序号
     * @returns 可展示地址；失败时为 null
     */
    async function readLocalPage(
        albumId: number,
        seq: number,
        page: number,
    ): Promise<string | null> {
        const cached = localPages.get(page)
        if (cached) {
            return cached
        }
        try {
            const result = await requestData<{ bytes: unknown }>(
                createRequest(getAssetThumbnailRoute, {
                    albumId,
                    seq,
                    size: LOCAL_PAGE_SIZE,
                }),
            )
            const bytes = normalizeLocalPageBytes(result.bytes)
            if (!bytes || bytes.byteLength === 0) {
                return null
            }
            // 复制成独立 ArrayBuffer 视图，避免 Blob 持有 IPC 返回的共享缓冲。
            const copy = new Uint8Array(bytes.byteLength)
            copy.set(bytes)
            const url = URL.createObjectURL(new Blob([copy], { type: 'image/webp' }))
            localPages.set(page, url)
            localPageObjectUrls.add(url)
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
    async function readLocalOriginal(albumId: number, seq: number): Promise<string | null> {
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
     * 取某一页缩略图时用的上游地址，与 readThumb 的选源保持一致。
     *
     * @param page 页序号
     * @returns 上游地址；没有时为 null
     */
    function thumbSourceUrl(page: number): string | null {
        const entry = detail.value?.pages[page - 1]
        const remotePage = entry?.remoteThumbUrl ?? null
        const candidate = entry?.thumbUrl ?? null
        if (candidate !== null && /^https?:\/\//i.test(candidate)) {
            return candidate
        }
        if (remotePage !== null && /^https?:\/\//i.test(remotePage)) {
            return remotePage
        }
        return candidate ?? (page === 1 ? (seed.value?.thumbUrl ?? null) : null)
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
     * 把上游地址换成签名地址，并在跟踪模式下同步进度与失败原因。
     *
     * @param raw 上游原始地址
     * @param usage 缓存分区
     * @param track 是否把这次下载作为当前进度来源（进度环/升级条）
     * @returns 签名地址与缓存命中标记；失败时为 null
     */
    async function resolveRemote(
        raw: string,
        usage: PixivImageUsage,
        track: boolean,
    ): Promise<PixivImageResolved | null> {
        if (track) {
            activeLoadUrl.value = raw
        }
        const memory = cachedPixivImageUrl(raw, usage)
        if (memory) {
            return { url: memory, cached: true }
        }
        const stop = subscribePixivImagePhase(raw, (event) => {
            if (event.phase === 'failed' && event.error) {
                imageError.value = event.error
            }
            if (!track || activeLoadUrl.value !== raw) {
                return
            }
            loadProgress.value = event.progress
            updateLoadSpeed()
        })
        try {
            return await loadResolvedPixivImage(raw, { usage })
        } finally {
            stop()
        }
    }

    /**
     * 取某一页的缩略图代理地址（仅作为原图与大图都失败后的回退）。
     *
     * @param page 页序号
     * @returns 已代理地址；没有可用地址时为 null
     */
    async function readThumb(page: number): Promise<string | null> {
        const cached = thumbPages.get(page)
        if (cached) {
            return cached
        }
        const raw = thumbSourceUrl(page)
        if (!raw) {
            return null
        }
        const resolved = await resolveRemote(raw, 'thumb', false)
        if (!resolved) {
            return null
        }
        thumbPages.set(page, resolved.url)
        return resolved.url
    }

    /**
     * 在线图先用已有缩略图占位，原图或大图就绪后会被覆盖。
     *
     * 仅当当前页还没有任何图片时生效；本地已有资源或缓存命中时不会被它抢先。
     *
     * @param page 页序号
     * @param token 当前页请求令牌
     * @returns 无
     */
    async function showThumbPlaceholder(page: number, token: number): Promise<void> {
        const url = await readThumb(page)
        if (token !== pageToken || url === null || pageUrl.value !== null) {
            return
        }
        applyImage(url, 'thumb')
    }

    /**
     * 取某一页的 1200px 大图代理地址。
     *
     * @param page 页序号
     * @returns 已代理地址；没有可推导地址或代理失败时为 null
     */
    async function readLarge(page: number): Promise<string | null> {
        const cached = largePages.get(page)
        if (cached) {
            return cached
        }
        const raw = deriveLargeImageUrl(largeSourceUrl(page))
        if (!raw) {
            return null
        }
        const resolved = await resolveRemote(raw, 'large', false)
        if (!resolved) {
            return null
        }
        largePages.set(page, resolved.url)
        return resolved.url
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
            const derived = originalFromPixivThumbUrl(thumb)
            if (derived) {
                candidates.add(derived)
            }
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
     * 远程取图主流程：缓存优先，原图过大时先出大图再后台替换原图。
     *
     * @param page 页序号
     * @param token 当前页请求令牌
     * @returns 无
     */
    async function loadRemotePage(page: number, token: number): Promise<void> {
        const thumbRaw = thumbSourceUrl(page)
        const derivedOriginal = originalFromPixivThumbUrl(thumbRaw)
        const knownOriginal = online.value?.urls[page - 1] ?? null
        let originalRaw = knownOriginal ?? derivedOriginal

        // 一：原图已在内存中解析过，直接展示完整原图，不经过缩略图与升级进度。
        if (originalRaw) {
            const cached = cachedPixivImageUrl(originalRaw, 'original')
            if (cached) {
                applyImage(cached, 'full')
                return
            }
        }

        const infoPromise: Promise<PixivIllustDetail | null> = online.value
            ? Promise.resolve(online.value)
            : ensureOnline(false, true)
        /** 当前原图请求；推导地址被详情更正时替换。 */
        let originalTask: Promise<PixivImageResolved | null> | null = null
        /** 启动（或复用）当前原图请求；强制跟踪进度。 */
        const startOriginal = (): Promise<PixivImageResolved | null> => {
            if (!originalRaw) {
                return Promise.resolve(null)
            }
            if (!originalTask) {
                originalTask = resolveRemote(originalRaw, 'original', true)
            }
            return originalTask
        }

        let info: PixivIllustDetail | null = null
        const pendingOriginal = originalRaw ? startOriginal() : null
        if (pendingOriginal) {
            // 原图请求与在线详情并行：磁盘缓存命中时原图会先回来，直接上屏不走升级条。
            const first = await Promise.race([
                pendingOriginal.then((value) => ({ kind: 'original' as const, value })),
                infoPromise.then((value) => ({ kind: 'info' as const, value })),
            ])
            if (token !== pageToken) {
                return
            }
            if (first.kind === 'original') {
                if (first.value) {
                    applyImage(first.value.url, 'full')
                    return
                }
                info = await infoPromise
                if (token !== pageToken) {
                    return
                }
            } else {
                info = first.value
            }
        } else {
            info = await infoPromise
            if (token !== pageToken) {
                return
            }
        }

        // 详情给出更准确的原图地址（例如非 jpg 扩展名）时，换用新地址重新取。
        const accurate = info?.urls[page - 1] ?? null
        if (accurate && accurate !== originalRaw) {
            originalRaw = accurate
            const cached = cachedPixivImageUrl(originalRaw, 'original')
            if (cached) {
                applyImage(cached, 'full')
                return
            }
            originalTask = null
        }

        const largeRaw = deriveLargeImageUrl(largeSourceUrl(page))
        if (isHeavyRemoteImage(info) && largeRaw) {
            // 原图过大：先展示 1200px 大图，再在后台等原图完成后无缝替换。
            const cachedLarge = cachedPixivImageUrl(largeRaw, 'large')
            const largeTask = cachedLarge
                ? Promise.resolve({ url: cachedLarge, cached: true })
                : resolveRemote(largeRaw, 'large', false)
            const fullTask = startOriginal()
            const large = await largeTask
            if (token !== pageToken) {
                return
            }
            if (large) {
                applyImage(large.url, 'large')
                upgradeTarget.value = 'original'
                const full = await fullTask
                if (token !== pageToken) {
                    return
                }
                if (full) {
                    applyImage(full.url, 'full')
                }
                return
            }
            // 大图也失败时退回等原图；仍失败则继续走下方缩略图回退。
            const full = await fullTask
            if (token !== pageToken) {
                return
            }
            if (full) {
                applyImage(full.url, 'full')
                return
            }
        } else {
            const full = await startOriginal()
            if (token !== pageToken) {
                return
            }
            if (full) {
                applyImage(full.url, 'full')
                return
            }
        }

        // 原图失败：先试 1200px 大图，最后才退回网格缩略图。
        const large = await readLarge(page)
        if (token !== pageToken) {
            return
        }
        if (large) {
            applyImage(large, 'large')
            return
        }
        const thumb = await readThumb(page)
        if (token !== pageToken) {
            return
        }
        if (thumb) {
            applyImage(thumb, 'thumb')
            return
        }
        failure.value = onlineError.value ?? imageError.value ?? t('pixiv.viewer.pageMissingHint')
    }

    /**
     * 显示指定页：按「本地 → 远程原图（缓存优先/大图先行）→ 缩略图」逐级回退。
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
            // 一级：本机已有该页资产时先立刻出图，再升级到本地原图。
            const entry = detail.value?.pages[page - 1]
            // 历史数据的分页映射可能缺失，首件本地资产仍可作为第 1 页兜底。
            const firstLocal = page === 1 ? detail.value?.firstLocal : undefined
            const localAlbumId = entry?.albumId ?? firstLocal?.albumId ?? null
            const localSeq = entry?.seq ?? firstLocal?.seq ?? null
            if (localAlbumId && localSeq !== null) {
                // 先取签名原图地址：本地原图可用时直接展示，不再经 IPC 拉回 1200 档缩略图字节。
                const full = await readLocalOriginal(localAlbumId, localSeq)
                if (token !== pageToken) {
                    return
                }
                if (full) {
                    applyImage(full, 'local')
                    return
                }
                const local = await readLocalPage(localAlbumId, localSeq, page)
                if (token !== pageToken) {
                    return
                }
                if (local) {
                    applyImage(local, 'local-thumb')
                    return
                }
            }
            // 本地没有可用图片时，先并行把已有缩略图放上屏占位，原图/大图继续加载。
            void showThumbPlaceholder(page, token)
            // 二级：远程取图（缓存优先；过大时先大图后原图）。
            await loadRemotePage(page, token)
        } catch (caught) {
            if (token === pageToken) {
                failure.value = describeIpcError(caught, t('common.error'))
            }
        } finally {
            if (token === pageToken) {
                pageLoading.value = false
                upgradeTarget.value = null
                loadProgress.value = null
                activeLoadUrl.value = null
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
     * 全部回退失败后的重试：清掉失败标记与页缓存重新取一次。
     *
     * @returns 无
     */
    async function retry(): Promise<void> {
        if (!detail.value && !online.value) {
            await reload()
            return
        }
        thumbPages.clear()
        largePages.clear()
        onlineFailed = false
        onlineTask = null
        onlineTaskSeq += 1
        onlineError.value = null
        imageError.value = null
        const fullUrl = online.value?.urls[pageIndex.value - 1]
        if (fullUrl) {
            forgetPixivImageFailure(fullUrl)
        }
        const raw = thumbSourceUrl(pageIndex.value)
        if (raw) {
            forgetPixivImageFailure(raw)
            const derived = originalFromPixivThumbUrl(raw)
            if (derived) {
                forgetPixivImageFailure(derived)
            }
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
     * 当前展示地址加载失败时回退到本机缩略图，避免本地原图地址失效时舞台空白。
     *
     * @returns 无
     */
    function handleImageError(): void {
        const local = localPages.get(pageIndex.value)
        if (quality.value === 'local' && local) {
            imageLoaded.value = false
            applyImage(local, 'local-thumb')
            return
        }
        if (quality.value === 'large') {
            const thumb = thumbPages.get(pageIndex.value)
            if (thumb) {
                imageLoaded.value = false
                applyImage(thumb, 'thumb')
            }
        }
    }

    /**
     * 换作品时清空页缓存、失败标记与在途句柄。
     *
     * @returns 无
     */
    function resetForWork(): void {
        pageToken += 1
        localPages.clear()
        releaseLocalPageUrls()
        thumbPages.clear()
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
        activeLoadUrl.value = null
    }

    onMounted(() => {
        // 下载速度只在真正下载时每 300ms 读一次采样，其余时间保持上一次读数。
        speedTimer = setInterval(() => {
            if (pageLoading.value && activeLoadUrl.value !== null) {
                updateLoadSpeed()
            }
        }, 300)
    })

    onBeforeUnmount(() => {
        if (speedTimer !== undefined) {
            clearInterval(speedTimer)
            speedTimer = undefined
        }
        releaseLocalPageUrls()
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
        placeholderActive,
        placeholderProgress,
        placeholderReceivedText,
        upgradeTarget,
        speedText,
        ringFading,
        backdropStyle,
        ensureOnline,
        showPage,
        goToPage,
        retry,
        handleImageError,
        resetForWork,
        invalidatePage,
    }
}
