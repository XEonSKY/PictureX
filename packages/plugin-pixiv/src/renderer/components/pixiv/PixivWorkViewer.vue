<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { buildPath, getAssetThumbnailRoute } from '@picturex/contracts'
import type {
    PixivComment,
    PixivIllustDetail,
    PixivOnlineWork,
    PixivWorkDetail,
} from '@picturex/contracts'
import type { PixivImageUsage } from '@picturex/contracts'
import type { PixivViewerQueueItem } from '../../lib/pixiv-viewer'
import { describeIpcError } from '@picturex/renderer/lib/ipc-error'
import { PxButton, PxIcon, PxInput } from '@xeonsky/app-ui'
import UgoiraPlayer from '../UgoiraPlayer.vue'
import PixivAuthorCard from './PixivAuthorCard.vue'
import { originalFromPixivThumbUrl, upgradePixivThumbUrl } from './pixiv-card'
import PixivThumbRing from './PixivThumbRing.vue'
import ViewerChrome from '@picturex/renderer/components/viewer/ViewerChrome.vue'
import type { ViewerChromeCapability } from '@picturex/renderer/components/viewer/viewer-capabilities'
import ViewerHelp from '@picturex/renderer/components/viewer/ViewerHelp.vue'
import ViewerWindowControls from '@picturex/renderer/components/ViewerWindowControls.vue'
import {
    cachedPixivImageUrl,
    forgetPixivImageFailure,
    loadPixivImageUrl,
    pixivImageSpeed,
    subscribePixivImagePhase,
} from './pixiv-images'
import { usePixivThumb } from './use-pixiv-thumb'
import { getAssetInfo } from '@picturex/renderer/lib/api/assets'
import { createRequest, requestData } from '@picturex/renderer/lib/api/core'
import {
    addPixivComment,
    getPixivIllust,
    getPixivWork,
    listPixivComments,
    listPixivRelated,
    setPixivBookmark,
} from '../../api/pixiv'
import PixivAvatar from './PixivAvatar.vue'
import PixivRemoteThumb from './PixivRemoteThumb.vue'
import { t } from '@picturex/renderer/lib/i18n'
import { formatBytes, formatDateTime } from '@picturex/renderer/lib/format'
import { clampKeybindingStepPx } from '@picturex/renderer/lib/keybinding-step'
import { requestOpenAsset } from '@picturex/renderer/lib/navigation'
import { requestOpenPixivAuthor } from '../../lib/pixiv-navigation'
import { usePreferences } from '@picturex/renderer/lib/preferences'
import { VIEWER_ZOOM_FACTOR } from '@picturex/renderer/lib/viewer-zoom'
import { useViewerKeys } from '@picturex/renderer/lib/viewer/keys'
import ViewerDetailPanel from '@picturex/renderer/components/viewer/ViewerDetailPanel.vue'
import ViewerDetailSection from '@picturex/renderer/components/viewer/ViewerDetailSection.vue'
import ViewerShell from '@picturex/renderer/components/viewer/ViewerShell.vue'
import AnimatedImagePlayer from '@picturex/renderer/components/viewer/AnimatedImagePlayer.vue'
import { useViewerSurface } from '@picturex/renderer/lib/viewer/surface'
import { usePixivOfflineMode } from '../../lib/pixiv-offline'
import { hotzoneDirection, type HotzoneDirection } from '@picturex/renderer/lib/viewer/hotzone-pan'

/** 本地模式：查看器只读本地资产，不请求上游详情/封面。 */
const offline = usePixivOfflineMode()

/**
 * 在线作品查看器：点作品卡直接看图，不再跳相册。
 *
 * 与相册查看器共用同一套外观与手感：深色舞台 + 悬浮胶囊工具条 + 右侧可开合抽屉，
 * 缩放/平移边界来自 lib/viewer-zoom。图片按三级回退取地址，任何一级成功就上屏：
 *
 * 1. 本机已有该页资产时用 2048 档缩略图（最稳，完全不联网）；
 * 2. 作品缓存里的分页地址或网格种子缩略图（经 `POST /pixiv/image` 代理）；
 * 3. 上游详情里的原图地址（需要登录与联网）。
 *
 * 三级都失败时才给出可读原因，并提供「重试」与「下载到本地」两条出口。
 *
 * 键盘：未缩放时 A/D 翻页（与方向键同义），缩放后 A/D/W/S 平移，不抢翻页；
 * 翻页与切作品都不收起右侧抽屉，抽屉里的作者卡片每次换作品都会重新判定关注状态。
 */
const props = withDefaults(
    defineProps<{
        /** 要浏览的作品号；空字符串表示关闭 */
        illustId: string
        /** 队列：调用方当前可见的作品列表，用于分P 到头后自动切到下一件 */
        queue?: PixivViewerQueueItem[]
        /** 点击项在队列中的下标；-1 表示单作品模式 */
        queueIndex?: number
        /** 队列之后调用方是否还有更多数据 */
        queueHasMore?: boolean
        /** 列表已有的作品摘要，用于首帧就能显示标题、作者与缩略图 */
        seed?: {
            /** 作品标题 */
            title: string
            /** 作者昵称 */
            userName: string
            /** 原文标签 */
            tags: string[]
            /** 上游方形缩略图地址，可缺省 */
            thumbUrl?: string | null
            /** 作者 ID，可缺省 */
            userId?: string | null
            /** 作品总页数，可缺省 */
            pageCount?: number
        } | null
    }>(),
    { queue: () => [], queueIndex: -1, queueHasMore: false, seed: null },
)

/** 组件事件。 */
const emit = defineEmits<{
    /** 关闭查看器 */
    close: []
    /** 请求把作品下载到本地 */
    download: [illustIds: string[]]
    /** 队列已到底部：请求调用方续页 */
    'request-more': []
    /** 点击标签：请求跳转标签页 */
    tag: [tag: string]
    /** 点击系列：请求打开系列页 */
    'open-series': [target: { id: string; title: string; authorId: string; authorName: string }]
    /** 点击相关作品：请求在同一查看器里切换到该作品 */
    'open-related': [work: PixivOnlineWork]
}>()

/** 本地页缩略图档位：2048 足够放大查看，又不至于像原图那样吃内存。 */
const LOCAL_PAGE_SIZE = 2048

/** 当前页图片的来源档位：local 原图、local-thumb 本机缩略图、thumb 网格缩略图、large 1200px 大图、full 上游原图。 */
type PageQuality = 'local' | 'local-thumb' | 'thumb' | 'large' | 'full'

/** 渲染层共享偏好：WSAD 平移的开关与步长。 */
const { keybindings } = usePreferences()

/** 作品本地详情。 */
const detail = ref<PixivWorkDetail | null>(null)
/** 详情加载中。 */
const detailLoading = ref(false)
/** 详情失败文案。 */
const detailError = ref<string | null>(null)
/** 当前页（1 起）。 */
const pageIndex = ref(1)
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
/** 上游详情：原图地址与收藏状态都来自它。 */
const online = ref<PixivIllustDetail | null>(null)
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
/** 收藏写入中。 */
const bookmarkBusy = ref(false)
/** 收藏失败文案。 */
const bookmarkError = ref<string | null>(null)
/** 动图播放器是否打开。 */
const ugoiraOpen = ref(false)
/** 右侧抽屉是否展开。 */
const drawerOpen = ref(false)
/** 队列游标：-1 表示单作品模式，不跟随列表前后移动。 */
const cursor = ref(-1)
/** 队列续页请求进行中。 */
const queueLoading = ref(false)
/** 舞台底部的提示文案（例如「已经到底了」）。 */
const queueNotice = ref<string | null>(null)
/** 提示消失定时器。 */
let noticeTimer: number | undefined
/** 切到上一件作品后是否要落到它的最后一页。 */
let pendingLastPage = false
/** 续页后是否还要继续切到下一件。 */
let pendingAdvance = false

/** 舞台节点：平移边界按它的视口尺寸计算。 */
const stageRef = ref<HTMLElement | null>(null)
/** 动图播放器实例：解码后由它返回画布节点。 */
const playerEl = ref<InstanceType<typeof AnimatedImagePlayer> | null>(null)

/** 工具条能力：作品查看器固定提供保存/详情/标签/缩放锁定与关闭。 */
const chromeCapabilities = computed<ViewerChromeCapability[]>(() => {
    const capabilities: ViewerChromeCapability[] = ['lockZoom', 'save', 'info', 'tags', 'close']
    if (pageUrl.value !== null) {
        capabilities.push('zoom')
    }
    if (playerEl.value?.supported === true) {
        capabilities.push('animate')
    }
    return capabilities
})
/** 当前承载画面变换的节点；动图解码后是画布，其余情况是原生图片。 */
const imageEl = computed<HTMLElement | null>(() => playerEl.value?.image ?? null)

/** 缩放/平移状态机；与相册、独立查看器共用一份实现。 */
const surface = useViewerSurface({
    image: () => imageEl.value,
    stage: () => stageRef.value,
    canZoom: () => pageUrl.value !== null,
    canPan: () => pageUrl.value !== null,
    onSwipe: (direction) => (direction === 1 ? nextPage() : prevPage()),
})
const {
    scale,
    dragging,
    fitMode,
    setScale,
    setFitMode,
    zoomBy,
    syncTransform,
    onWheel,
    onDoubleClick,
    dispose: disposeSurface,
} = surface

/** 缩放锁定：开启后换页保留倍率与旋转，只把平移归零。 */
const zoomLocked = ref(false)

/** 切换缩放锁定。 */
function toggleZoomLock(): void {
    zoomLocked.value = !zoomLocked.value
}

/** 键位帮助浮层。 */
const helpOpen = ref(false)

/** 本地页缓存：页序号 → data URL。 */
const localPages = new Map<number, string>()

/** 本地资产签名原图地址缓存：`相册:序号` → 地址（不可用时为 null）。 */
const localOriginals = new Map<string, string | null>()
/** 缩略图代理缓存：页序号 → 已代理地址。 */
const thumbPages = new Map<number, string>()
/** 原图代理缓存：页序号 → 已代理地址。 */
const remotePages = new Map<number, string>()
/** 1200px 大图代理缓存：页序号 → 已代理地址。 */
const largePages = new Map<number, string>()
/** 当前页请求序号，翻页连点时丢弃过期结果。 */
let pageToken = 0

/** 调用方给出的队列。 */
const queue = computed<PixivViewerQueueItem[]>(() => props.queue ?? [])
/** 队列里当前这一件；单作品模式为 null。 */
const activeItem = computed<PixivViewerQueueItem | null>(() =>
    cursor.value >= 0 ? (queue.value[cursor.value] ?? null) : null,
)
/** 首帧摘要：队列项优先，其次调用方给的 seed。 */
const seed = computed<{
    title: string
    userName: string
    tags: string[]
    thumbUrl?: string | null
    userId?: string | null
    pageCount?: number
} | null>(() => {
    const item = activeItem.value
    if (item) {
        return {
            title: item.title,
            userName: item.userName,
            tags: item.tags,
            thumbUrl: item.thumbUrl,
            userId: item.userId,
            pageCount: item.pageCount,
        }
    }
    return props.seed ?? null
})
/** 当前作品号：队列模式下取游标指向的那一件。 */
const activeIllustId = computed<string>(() => activeItem.value?.illustId ?? props.illustId)

/** 右侧抽屉里的相关作品；上游推荐失败时保持为空，不打扰浏览。 */
const related = ref<PixivOnlineWork[]>([])
/** 相关作品正在读取。 */
const relatedLoading = ref(false)
/** 已经请求过相关作品的作品号：抽屉反复开关不重复联网。 */
let relatedLoadedFor = ''

/** 当前作品的评论（第一页与已加载的后续页）。 */
const comments = ref<PixivComment[]>([])
/** 评论下一页游标；null 表示没有更多。 */
const commentCursor = ref<string | null>(null)
/** 评论首屏加载中。 */
const commentLoading = ref(false)
/** 评论翻页加载中。 */
const commentMore = ref(false)
/** 评论加载失败原因。 */
const commentError = ref<string | null>(null)
/** 评论输入框内容。 */
const commentDraft = ref('')
/** 评论发送中。 */
const commentPosting = ref(false)
/** 已经请求过评论的作品号。 */
let commentsLoadedFor = ''

/**
 * 读取评论：首屏与翻页共用，失败只提示本区块。
 *
 * @param illustId 作品号
 * @param more 是否追加下一页
 * @returns 无
 */
async function loadComments(illustId: string, more = false): Promise<void> {
    if (illustId === '' || offline.value) {
        return
    }
    if (more) {
        if (commentCursor.value === null || commentMore.value) {
            return
        }
        commentMore.value = true
    } else {
        if (commentsLoadedFor === illustId) {
            return
        }
        commentsLoadedFor = illustId
        comments.value = []
        commentCursor.value = null
        commentLoading.value = true
    }
    commentError.value = null
    try {
        const page = await listPixivComments(illustId, {
            limit: 20,
            ...(more && commentCursor.value !== null ? { cursor: commentCursor.value } : {}),
        })
        if (activeIllustId.value !== illustId) {
            return
        }
        comments.value = more ? [...comments.value, ...page.items] : page.items
        commentCursor.value = page.nextCursor
    } catch (caught) {
        if (activeIllustId.value === illustId) {
            commentError.value = describeIpcError(caught, t('pixiv.comments.failed'))
        }
    } finally {
        if (activeIllustId.value === illustId) {
            commentLoading.value = false
            commentMore.value = false
        }
    }
}

/**
 * 把评论时间格式化成可读文本；无法解析时原样返回。
 *
 * @param created ISO 时间串
 * @returns 展示文本
 */
function commentTime(created: string): string {
    const time = Date.parse(created)
    return Number.isFinite(time) ? formatDateTime(time) : created
}

/**
 * 发送评论：成功后清空输入框并重读第一页。
 *
 * @returns 无
 */
async function postComment(): Promise<void> {
    const text = commentDraft.value.trim()
    const illustId = activeIllustId.value
    if (text === '' || illustId === '' || commentPosting.value) {
        return
    }
    commentPosting.value = true
    commentError.value = null
    try {
        await addPixivComment(illustId, text)
        commentDraft.value = ''
        commentsLoadedFor = ''
        await loadComments(illustId)
    } catch (caught) {
        commentError.value = describeIpcError(caught, t('pixiv.comments.postFailed'))
    } finally {
        commentPosting.value = false
    }
}

/**
 * 读取当前作品的相关作品。
 *
 * 只在抽屉打开时请求；失败按「没有推荐」处理，界面不出现错误块。
 *
 * @param illustId 作品号
 * @returns 无
 */
async function loadRelated(illustId: string): Promise<void> {
    if (illustId === '' || offline.value || relatedLoadedFor === illustId) {
        return
    }
    relatedLoadedFor = illustId
    relatedLoading.value = true
    related.value = []
    try {
        const page = await listPixivRelated(illustId, { limit: 12 })
        if (activeIllustId.value !== illustId) {
            return
        }
        related.value = page.items
    } catch {
        // 未登录、限流或上游没有推荐：保持空列表即可。
    } finally {
        if (activeIllustId.value === illustId) {
            relatedLoading.value = false
        }
    }
}
/** 作品标题。 */
const title = computed<string>(
    () => detail.value?.title ?? online.value?.title ?? seed.value?.title ?? '',
)
/** 作者昵称。 */
const userName = computed<string>(
    () => detail.value?.userName ?? online.value?.userName ?? seed.value?.userName ?? '',
)
/** 标签列表。 */
const tags = computed<string[]>(
    () => detail.value?.tags ?? online.value?.tags ?? seed.value?.tags ?? [],
)
/** 在线详情里的作品类型标签。 */
const detailType = computed<string | null>(() => {
    const type = online.value?.illustType ?? detail.value?.illustType
    if (!type) {
        return null
    }
    return t(
        type === 'manga'
            ? 'pixiv.detail.typeManga'
            : type === 'ugoira'
              ? 'pixiv.detail.typeUgoira'
              : 'pixiv.detail.typeIllust',
    )
})

/** 首图尺寸；上游没给时为 null。 */
const detailSize = computed<string | null>(() => {
    const width = online.value?.width
    const height = online.value?.height
    return width && height ? `${String(width)} × ${String(height)}` : null
})

/** 发布时间，按应用语言格式化。 */
const detailPublished = computed<string | null>(() => {
    const created = online.value?.createDate ?? detail.value?.createDate
    if (!created) {
        return null
    }
    // 上游给的是 ISO 8601 字符串，格式化函数只接受毫秒时间戳。
    const timestamp = Date.parse(created)
    return Number.isFinite(timestamp) ? formatDateTime(timestamp, { dateStyle: 'medium' }) : null
})

/** 系列名与序号。 */
const detailSeries = computed<string | null>(() => {
    const series = online.value?.series ?? detail.value?.series
    return series ? `${series.title} · #${String(series.order)}` : null
})

/** 当前作品所属系列；没有系列时为 null。 */
const detailSeriesInfo = computed(() => online.value?.series ?? detail.value?.series ?? null)

/**
 * 打开当前作品所属的系列页。
 *
 * @returns 无
 */
function openSeries(): void {
    const series = detailSeriesInfo.value
    if (!series) {
        return
    }
    emit('open-series', {
        id: series.id,
        title: series.title,
        authorId: authorKey.value,
        authorName: userName.value,
    })
}

/** 浏览、收藏与评论统计。 */
const detailStats = computed<string | null>(() => {
    const stats = online.value?.stats ?? detail.value?.stats
    if (!stats) {
        return null
    }
    // 本地缓存可能从未抓到统计：全 0 且没有在线详情时不摆一行空数字。
    if (!online.value && stats.views + stats.bookmarks + stats.comments === 0) {
        return null
    }
    return t('pixiv.detail.stats', {
        views: stats.views,
        bookmarks: stats.bookmarks,
        comments: stats.comments,
    })
})

/** 作品简介。 */
const detailDescription = computed<string>(
    () => online.value?.description ?? detail.value?.description ?? '',
)

/** 作品总页数。 */
const pageCount = computed<number>(() =>
    Math.max(
        detail.value?.pageCount ?? 0,
        detail.value?.pages.length ?? 0,
        online.value?.pageCount ?? 0,
        activeItem.value?.pageCount ?? 0,
        seed.value?.pageCount ?? 0,
        1,
    ),
)
/** 队列之后是否还有数据：决定「下一页」是切作品还是续页。 */
const queueHasNext = computed<boolean>(
    () => cursor.value >= 0 && (cursor.value + 1 < queue.value.length || props.queueHasMore),
)
/** 是否还有上一页：第一页时会退到上一件作品的最后一页。 */
const hasPrev = computed<boolean>(() => pageIndex.value > 1 || cursor.value > 0)
/** 是否还有下一页：作品内下一页，或队列里的下一件。 */
const hasNext = computed<boolean>(() => pageIndex.value < pageCount.value || queueHasNext.value)
/** 是否已收藏。 */
const bookmarked = computed<boolean>(() => online.value?.bookmarked === true)
/** 收藏状态是否已知：未登录或上游失败时按钮置灰。 */
const bookmarkReady = computed<boolean>(() => online.value !== null)
/** 是否动图作品：详情优先，详情未到时用队列项的标记。 */
const isUgoira = computed<boolean>(
    () =>
        detail.value?.isUgoira === true ||
        (detail.value === null && activeItem.value?.isUgoira === true),
)
/** 是否已经知道作者键。 */
const authorKey = computed<string>(() => {
    const id = (detail.value?.userId ?? online.value?.userId ?? seed.value?.userId ?? '').trim()
    if (id !== '') {
        return id
    }
    const name = userName.value.trim()
    return name === '' ? '' : `name:${name}`
})
/** 当前是否只拿到缩略图：界面标注「当前仅缩略图」。 */
const thumbOnly = computed<boolean>(
    () => (quality.value === 'thumb' || quality.value === 'local-thumb') && pageUrl.value !== null,
)
/** 当前是否只拿到 1200px 大图：标注「当前为大图」，不当作「仅缩略图」。 */
const largeOnly = computed<boolean>(() => quality.value === 'large' && pageUrl.value !== null)
/** 底部元信息的补充提示：大图标记、缩略图标记，或队列里的位置。 */
const hint = computed<string | null>(() => {
    if (largeOnly.value) {
        return t('pixiv.viewer.largeOnly')
    }
    if (thumbOnly.value) {
        return t('pixiv.viewer.thumbOnly')
    }
    if (cursor.value >= 0 && queue.value.length > 1) {
        return t('pixiv.viewer.queuePosition', {
            current: cursor.value + 1,
            total: queue.value.length,
        })
    }
    return null
})
/**
 * 底部元信息的媒体标识。
 *
 * 本地已下载的页显示真实文件名（用户最认这个）；否则显示 Pixiv 的 PID_pN 形式，
 * 让用户一眼知道自己在看哪一件作品的第几页。
 */
const mediaLabel = computed<string | null>(() => {
    const entry = detail.value?.pages[pageIndex.value - 1]
    if (entry?.seq !== null && entry?.seq !== undefined && entry.albumId) {
        const name = localFileNames.get(`${entry.albumId}:${String(entry.seq)}`)
        if (name) {
            return name
        }
    }
    const id = activeIllustId.value
    return id === '' ? null : `${id}_p${String(pageIndex.value - 1)}`
})

/** 本地资产文件名缓存：`相册:序号` → 文件名。 */
const localFileNames = new Map<string, string>()

/** 本地库命中信息：作品在本机已下载的页数；未入库时为 null。 */
const localSource = computed<{ localPages: number; assetCount: number } | null>(() => {
    const item = detail.value
    if (!item) {
        return null
    }
    return { localPages: item.localPages, assetCount: item.assetCount }
})

/** 「在本地库查看」的目标资产：当前页优先，其次作品在本机的第一件资产。 */
const localTarget = computed<{ albumId: string; seq: number } | null>(() => {
    const entry = detail.value?.pages[pageIndex.value - 1]
    if (entry?.albumId && entry.seq !== null && entry.seq !== undefined) {
        return { albumId: entry.albumId, seq: entry.seq }
    }
    const first = detail.value?.firstLocal
    return first ? { albumId: first.albumId, seq: first.seq } : null
})

/** 原图未取到时的温和提示：带真实原因，缩略图与大图都不算失败。 */
const originalNotice = computed<string | null>(() => {
    if (quality.value !== 'thumb' && quality.value !== 'large') {
        return null
    }
    const reason = onlineError.value ?? imageError.value
    if (!reason) {
        return null
    }
    return t('pixiv.viewer.originalUnavailable', { reason })
})

/** 顶部提示条：收藏失败优先，其次是原图未取到的温和提示。 */
const notification = computed<string | null>(() => bookmarkError.value ?? originalNotice.value)
/** 提示条是否带重试入口：只有原图未取到时给。 */
const notificationRetry = computed<boolean>(
    () => bookmarkError.value === null && originalNotice.value !== null,
)

/**
 * 由方形缩略图地址推导 1200px 大图地址。
 *
 * 上游只有方形缩略图与 master1200 两档时，把路径里唯一的 `/c/<尺寸>_<质量>/`
 * 段换成 `/c/1200x1200/`、文件名后缀 `_square1200` 换成 `_master1200`；
 * 有多段 `c/` 或换完没变化的地址一律放弃，交给调用方保留缩略图。
 *
 * @param thumbUrl 上游方形缩略图地址
 * @returns 1200px 大图地址；无法推导时为 null
 */
function largeImageUrl(thumbUrl: string | null): string | null {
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
 * 把上游地址换成签名地址，并记录失败原因。
 *
 * 失败原因来自 `pixiv.image` 事件（登录失效、HTTP 404、下载失败等），
 * 只对本次请求订阅，返回前退订，不会把旧页面的原因带到新页面。
 *
 * @param raw 上游原始地址
 * @param usage 缓存分区
 * @returns 已代理地址；失败时为 null
 */
/** 当前正在下载的上游地址：进度环与速度跟随它，而不是网格缩略图。 */
const activeLoadUrl = ref<string | null>(null)
/** 当前下载速度（字节/秒）；只在实际收到字节后更新。 */
const loadSpeed = ref<number | null>(null)
/** 当前原图下载的真实进度（0..1）；长度未知时 null。 */
const loadProgress = ref<number | null>(null)
/** 速度轮询定时器：字节事件稀疏时也能平滑回落。 */
let speedTimer: ReturnType<typeof setInterval> | undefined

/**
 * 刷新下载速度读数。
 *
 * @returns 无
 */
function updateLoadSpeed(): void {
    loadSpeed.value = pixivImageSpeed(activeLoadUrl.value)
}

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
 * 只用于画进度环与推导大图，不直接当最终画面；本地已有图时不联网也不画环。
 *
 * @returns 上游原始地址；没有可用地址时为 null
 */
function currentRemoteUrl(): string | null {
    if (offline.value) {
        return null
    }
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
/** 下载速度文案：优先跟当前原图请求，退回缩略图请求；缓存命中时不显示。 */
const speedText = computed<string>(() => {
    const speed = loadSpeed.value ?? pageThumb.speed.value
    return speed === null || speed <= 0 ? '' : `${formatBytes(speed)}/s`
})

/** 完成淡出标记。 */
const ringFading = computed<boolean>(() => ringStatus.value === 'success' && pageUrl.value !== null)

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
async function readLocalPage(albumId: string, seq: number, page: number): Promise<string | null> {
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
 * 资产详情现在带 `originalUrl`（pxasset 协议签名），查看器据此显示像素级原图；
 * 拿不到时返回 null，由缩略图兜底。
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
 * 地址优先取作品缓存的分页地址（未联网即可读到），首屏还能用网格种子兜底。
 *
 * @param page 页序号
 * @returns 已代理地址；没有可用地址时为 null
 */
async function readThumbPage(page: number): Promise<string | null> {
    if (offline.value) {
        return null
    }
    const cached = thumbPages.get(page)
    if (cached) {
        return cached
    }
    const raw = thumbSourceUrl(page)
    if (!raw) {
        return null
    }
    const signed = cachedPixivImageUrl(raw) ?? (await loadPixivImageUrl(raw, { usage: 'thumb' }))
    if (!signed) {
        return null
    }
    thumbPages.set(page, signed)
    return signed
}

/**
 * 确保上游详情已加载（收藏状态与原图地址都来自它）。
 *
 * 同一件作品共用一次在途请求：打开时并行拉取、翻页时复用，不重复连线。
 * 每次换作品都强制重取一次，收藏状态以这次结果为准，不沿用列表里的旧值。
 *
 * @param force 为 true 时忽略上一次失败，重新请求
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
 * 上游可能返回空的 `urls`（分P 未下发），此时不当作错误：让调用方退回缩略图，
 * 由界面标注「当前仅缩略图」。
 *
 * @param page 页序号
 * @returns 已代理地址；取不到时为 null
 */
async function readOnlinePage(page: number): Promise<string | null> {
    const entry = detail.value?.pages[page - 1]
    const missingLocal = !entry?.albumId || entry.seq === null
    // 本地模式只为“尚未下载的分P”破例：这是缺失自动下载，不是展示在线内容。
    if (offline.value && !missingLocal) {
        return null
    }
    const cached = remotePages.get(page)
    if (cached) {
        return cached
    }
    // 先走详情：详情里的原图地址带真实扩展名（png/webp 很常见），
    // 按缩略图路径推导只会得到 jpg，遇到非 JPEG 作品必然 404 并拖慢首图。
    const info = await ensureOnline(false, missingLocal)
    const raw = info?.urls[page - 1] ?? null
    if (raw) {
        // 原图分区失败时再按缩略图分区取一次同一地址：分区配额或类型判定把它挡下来时，
        // 至少还能拿到同样像素级的字节，而不是把画面留在网格缩略图上。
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
 * 作品级方形缩略图只对应第一页，因此第二页起只认该页自己的方形地址：
 * 用封面去推会把第一页的图显示到后面的页上。
 *
 * @param page 页序号
 * @returns 方形缩略图地址；没有时为 null
 */
function largeSourceUrl(page: number): string | null {
    const pageThumb = thumbSourceUrl(page)
    if (pageThumb !== null && largeImageUrl(pageThumb) !== null) {
        return pageThumb
    }
    if (page !== 1) {
        return null
    }
    return upgradePixivThumbUrl(detail.value?.remoteThumbUrl ?? seed.value?.thumbUrl ?? null)
}

/**
 * 取当前页的 1200px 大图：原图失败后由该页的方形缩略图推导并代理。
 *
 * 放在原图与网格缩略图之间，是为了让「未登录 / 限流」时画面仍然够看，
 * 而不是停在 360px 的网格缩略图上。大图同样进 cover 分区缓存。
 *
 * @param page 页序号
 * @returns 已代理地址；没有可推导地址或代理失败时为 null
 */
async function readLargePage(page: number): Promise<string | null> {
    if (offline.value) {
        return null
    }
    const cached = largePages.get(page)
    if (cached) {
        return cached
    }
    const raw = largeImageUrl(largeSourceUrl(page))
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
 * 清掉本页候选地址的失败记录：每次切页都重新判定，不沿用上一轮的失败结果。
 *
 * 只清当前页会用到的地址，翻页连按时不会把整部作品的失败记录一起抹掉。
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
        const large = largeImageUrl(url)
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
 * 每次调用都重新判定：清掉上一页的失败原因与取图结果，同一页重试也不会沿用旧失败状态。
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
    activeLoadUrl.value = null
    clearPageFailures(page)
    pageLoading.value = true
    try {
        // 一级：本机已有该页资产时先立刻出图，再并行升级到原图。
        // 缩略图只是「先看到」，最终展示的必须是资产原图，否则用户会觉得没打开原图。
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
        const full = await readOnlinePage(page)
        if (token !== pageToken) {
            return
        }
        if (full) {
            applyImage(full, 'full')
            return
        }
        // 四级：由方形缩略图推导 1200px 大图，比网格缩略图清楚得多。
        // 只有当前二级确实是小图时才升级：分页字段本身就是原图时，换大图反而是降级。
        const large = await readLargePage(page)
        if (token !== pageToken) {
            return
        }
        const thumbIsSmall =
            thumb === null || (thumbRaw !== null && largeImageUrl(thumbRaw) !== null)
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
        }
    }
}

/**
 * 读取作品详情并显示第一页。
 *
 * 详情拿不到（在线作品未入本地库）时仍继续走缩略图与原图两级，
 * 由 seed 提供标题与作者，不会停在空白画面上。
 *
 * @param illustId 作品号
 * @returns 无
 */
async function load(illustId: string): Promise<void> {
    pageToken += 1
    // 换作品时清掉上一件的页缓存与失败标记，避免串图。
    localPages.clear()
    thumbPages.clear()
    remotePages.clear()
    largePages.clear()
    onlineFailed = false
    onlineTask = null
    onlineTaskSeq += 1
    onlineError.value = null
    imageError.value = null
    online.value = null
    detail.value = null
    detailError.value = null
    pageUrl.value = null
    quality.value = null
    imageLoaded.value = false
    failure.value = null
    bookmarkError.value = null
    queueLoading.value = false
    ugoiraOpen.value = false
    pageIndex.value = 1
    resetTransform()
    if (!illustId) {
        pendingLastPage = false
        return
    }
    detailLoading.value = true
    // 本地库与上游详情并行：本地决定来源区块与页映射，上游决定收藏状态与原图地址。
    void ensureOnline(true)
    try {
        detail.value = await getPixivWork(illustId)
    } catch (caught) {
        detailError.value = describeIpcError(caught, t('common.error'))
    } finally {
        detailLoading.value = false
    }
    if (activeIllustId.value !== illustId) {
        return
    }
    // 「上一件」要落在它的最后一页：页数此时才由详情确定。
    const target = pendingLastPage ? pageCount.value : 1
    pendingLastPage = false
    await showPage(target)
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
 * 在舞台底部闪现一条提示。
 *
 * @param message 提示文案
 * @returns 无
 */
function flashNotice(message: string): void {
    queueNotice.value = message
    if (noticeTimer !== undefined) {
        window.clearTimeout(noticeTimer)
    }
    noticeTimer = window.setTimeout(() => {
        noticeTimer = undefined
        queueNotice.value = null
    }, 2400)
}

/**
 * 切到队列里的某一件作品。
 *
 * 只移动游标：真正的加载由 `activeIllustId` 的监听统一触发，避免同一件作品被加载两次。
 *
 * @param index 队列下标
 * @param lastPage 是否直接落到该作品的最后一页
 * @returns 无
 */
function switchWork(index: number, lastPage: boolean): void {
    if (!queue.value[index]) {
        return
    }
    pageToken += 1
    pendingLastPage = lastPage
    pendingAdvance = false
    queueLoading.value = false
    queueNotice.value = null
    cursor.value = index
}

/**
 * 下一个分页：作品内翻页；到最后一页（或单页作品）时切到队列里的下一件。
 *
 * @returns 无
 */
function nextPage(): void {
    if (!activeIllustId.value) {
        return
    }
    if (pageIndex.value < pageCount.value) {
        goToPage(pageIndex.value + 1)
        return
    }
    if (cursor.value < 0) {
        flashNotice(t('pixiv.list.end'))
        return
    }
    if (cursor.value + 1 < queue.value.length) {
        switchWork(cursor.value + 1, false)
        return
    }
    // 队列已到末尾：调用方还有数据就续页，续到之后由队列长度变化触发切换。
    if (props.queueHasMore) {
        pendingAdvance = true
        queueLoading.value = true
        emit('request-more')
        return
    }
    flashNotice(t('pixiv.list.end'))
}

/**
 * 上一个分页：作品内翻页；第一页时切到上一件作品的最后一页。
 *
 * @returns 无
 */
function prevPage(): void {
    if (!activeIllustId.value) {
        return
    }
    if (pageIndex.value > 1) {
        goToPage(pageIndex.value - 1)
        return
    }
    if (cursor.value <= 0) {
        goToPage(1)
        return
    }
    switchWork(cursor.value - 1, true)
}

/**
 * 全部回退失败后的重试：清掉失败标记与代理缓存重新取一次。
 *
 * 失败黑名单也一并清掉，否则同一地址会在冷却期内直接返回失败，重试成了空动作。
 *
 * @returns 无
 */
async function retry(): Promise<void> {
    if (!detail.value && !online.value) {
        await load(activeIllustId.value)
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
        const large = largeImageUrl(raw)
        if (large) {
            forgetPixivImageFailure(large)
        }
    }
    online.value = null
    await showPage(pageIndex.value)
}

/** 重置缩放与平移；换页时调用。 */
function resetZoom(): void {
    surface.reset()
}

/** 换页时重置视图变换；锁定开启时只归零平移，与内置查看器一致。 */
function resetTransform(): void {
    if (zoomLocked.value) {
        surface.setPan(0, 0)
        return
    }
    surface.reset()
}

/**
 * 图片解码完成：淡入并按当前缩放摆放。
 *
 * @returns 无
 */
function onImageLoad(): void {
    imageLoaded.value = true
    syncTransform()
}

/**
 * 应用工具条输入框里键入的缩放百分比。
 *
 * @param percent 百分比数值（100 表示 1 倍）
 * @returns 无
 */
function onZoomPercent(percent: number): void {
    setScale(percent / 100)
}

/**
 * 开始拖拽平移；只处理左键。
 *
 * @param event 指针事件
 * @returns 无
 */
function onPointerDown(event: PointerEvent): void {
    if (event.button !== 0) {
        return
    }
    surface.onPointerDown(event)
}

/**
 * 切换收藏。
 *
 * @returns 无
 */
async function toggleBookmark(): Promise<void> {
    if (bookmarkBusy.value || !bookmarkReady.value) {
        return
    }
    bookmarkBusy.value = true
    bookmarkError.value = null
    try {
        const result = await setPixivBookmark(activeIllustId.value, !bookmarked.value)
        if (online.value) {
            online.value = { ...online.value, bookmarked: result.bookmarked }
        }
    } catch (caught) {
        bookmarkError.value =
            caught instanceof Error && caught.message
                ? caught.message
                : t('pixiv.viewer.bookmarkFailed')
    } finally {
        bookmarkBusy.value = false
    }
}

/**
 * 在本地库里打开当前作品：定位到当前页对应的资产，并收起查看器。
 *
 * 走跨视图导航请求，相册页会解析相册并定位到该资产；
 * 本机没有该作品的资产时按钮为禁用态，这里再兜一次。
 *
 * @returns 无
 */
function openLocal(): void {
    const target = localTarget.value
    if (!target) {
        return
    }
    requestOpenAsset(target.albumId, target.seq)
    emit('close')
}

/**
 * 跳转作者页：写入跨视图导航请求并收起查看器。
 *
 * @returns 无
 */
function openAuthorPage(): void {
    const key = authorKey.value
    if (key === '') {
        return
    }
    requestOpenPixivAuthor(key)
    emit('close')
}

/**
 * 请求下载当前作品。
 *
 * @returns 无
 */
function requestDownload(): void {
    emit('download', [activeIllustId.value])
}

/**
 * 切换右侧详情抽屉。
 *
 * @returns 无
 */
function toggleDrawer(): void {
    drawerOpen.value = !drawerOpen.value
}

/**
 * 按方向平移一步：只在放大后生效，步长取按键绑定里的 WSAD 设置。
 *
 * @param direction 方向（-1/0/1）
 * @returns 无
 */
function panByKeyboard(direction: HotzoneDirection): void {
    const settings = keybindings.value.wsadHotzone
    if (!settings.enabled) {
        return
    }
    const step = clampKeybindingStepPx(settings.stepPx)
    surface.panBy(direction.dx * step, direction.dy * step)
}

/** 用户键位表里的查看器动作。 */
const viewerKeys = useViewerKeys(
    {
        close: () => {
            if (drawerOpen.value) {
                drawerOpen.value = false
                return
            }
            emit('close')
        },
        prev: prevPage,
        next: nextPage,
        zoomIn: () => zoomBy(VIEWER_ZOOM_FACTOR),
        zoomOut: () => zoomBy(1 / VIEWER_ZOOM_FACTOR),
        zoomReset: resetZoom,
    },
    () => keybindings.value.overrides,
)

/**
 * 键盘操作：Esc 关闭（先收抽屉）、← → 翻页、A/D 未缩放时翻页、放大后 WASD 平移、加减号缩放。
 *
 * A/D 与 WSAD 热区共用一个键位：未缩放时它们切页，缩放后让位给平移，
 * 因此在输入框里打字时本处理器整体让开，避免把文字输入变成翻页。
 *
 * @param event 键盘事件
 * @returns 无
 */
function onKeydown(event: KeyboardEvent): void {
    if (!activeIllustId.value) {
        return
    }
    const target = event.target
    const editing =
        target instanceof HTMLElement &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
    if (editing && event.key !== 'Escape') {
        return
    }
    // 问号打开键位帮助；帮助打开期间只响应 Esc 与再次按问号。
    if (event.key === '?') {
        event.preventDefault()
        helpOpen.value = !helpOpen.value
        return
    }
    if (helpOpen.value) {
        if (event.key === 'Escape') {
            event.preventDefault()
            helpOpen.value = false
        }
        return
    }
    if (!event.ctrlKey && !event.metaKey && !event.altKey) {
        const direction = hotzoneDirection(event)
        if (direction) {
            // 放大后 A/D/W/S 一律走平移，绝不切页；未缩放时只有 A/D 翻页。
            if (scale.value > 1) {
                event.preventDefault()
                panByKeyboard(direction)
                return
            }
            if (direction.dx < 0) {
                event.preventDefault()
                prevPage()
                return
            }
            if (direction.dx > 0) {
                event.preventDefault()
                nextPage()
                return
            }
            return
        }
    }
    // 关闭 / 翻页 / 缩放一律走用户键位表，与相册查看器保持同一含义。
    if (viewerKeys(event)) {
        event.preventDefault()
        return
    }
    if (event.key === 'PageUp') {
        event.preventDefault()
        prevPage()
        return
    }
    if (event.key === 'PageDown') {
        event.preventDefault()
        nextPage()
        return
    }
    if (event.key === ' ' || event.key === 'Spacebar') {
        // 空格切换动图预览；非动图作品不拦截，避免吞掉其它控件的空格。
        if (!isUgoira.value) {
            return
        }
        event.preventDefault()
        toggleUgoiraPreview()
        return
    }
    if (event.key === '+' || event.key === '=') {
        event.preventDefault()
        zoomBy(VIEWER_ZOOM_FACTOR)
        return
    }
    if (event.key === '-') {
        event.preventDefault()
        zoomBy(1 / VIEWER_ZOOM_FACTOR)
        return
    }
    if (event.key === '0') {
        resetZoom()
    }
}

/**
 * 点击查看器的空白处：直接退出。
 *
 * 只处理落在根节点自身与舞台空白上的点击；画布、左右翻页区、胶囊与抽屉都有
 * 自己的处理并会阻止冒泡，因此不会误关。
 *
 * @returns 无
 */
function onBackdropClick(): void {
    if (drawerOpen.value) {
        drawerOpen.value = false
        return
    }
    emit('close')
}

/**
 * 切换动图播放与暂停；非动图或环境不支持时播放器自己忽略。
 *
 * @returns 无
 */
function toggleAnimation(): void {
    playerEl.value?.togglePlayback()
}

/**
 * 在 1x 与 2x 之间切换动图倍速。
 *
 * @returns 无
 */
function cycleAnimationSpeed(): void {
    playerEl.value?.cycleSpeed()
}

/**
 * 点击图片：动图作品切换播放/暂停，其它作品不做处理。
 *
 * @returns 无
 */
function onStageClick(event: MouseEvent): void {
    if (scale.value > 1) {
        return
    }
    // 点的是图片本身（动图）就切换预览；点在图片外的空白处则退出查看器。
    const target = event.target
    if (!(target instanceof HTMLImageElement) && !(target instanceof HTMLVideoElement)) {
        if (drawerOpen.value) {
            drawerOpen.value = false
            return
        }
        emit('close')
        return
    }
    toggleUgoiraPreview()
}

/**
 * 切换动图预览的播放与暂停。
 *
 * @returns 无
 */
function toggleUgoiraPreview(): void {
    if (!isUgoira.value) {
        return
    }
    ugoiraOpen.value = !ugoiraOpen.value
}

watch(
    () => [props.illustId, props.queueIndex] as const,
    ([illustId]) => {
        if (!illustId) {
            cursor.value = -1
            drawerOpen.value = false
            return
        }
        const index = props.queueIndex
        const item = index >= 0 ? queue.value[index] : null
        // 只在队列项与传入作品号一致时才接管游标，否则按单作品模式浏览。
        cursor.value = item && item.illustId === illustId ? index : -1
        // 打开即进入图片详情：默认展开右侧信息抽屉。
        drawerOpen.value = true
    },
    { immediate: true },
)

watch(
    activeIllustId,
    (value) => {
        void load(value)
    },
    { immediate: true },
)

// 续页回来后队列变长：继续切到下一件；调用方明确没有更多时给出到底提示。
watch(
    () => queue.value.length,
    (length) => {
        if (!pendingAdvance) {
            return
        }
        if (cursor.value + 1 < length) {
            pendingAdvance = false
            queueLoading.value = false
            switchWork(cursor.value + 1, false)
            return
        }
        if (!props.queueHasMore) {
            pendingAdvance = false
            queueLoading.value = false
            flashNotice(t('pixiv.list.end'))
        }
    },
)

watch(
    () => props.queueHasMore,
    (hasMore) => {
        if (!hasMore && pendingAdvance) {
            pendingAdvance = false
            queueLoading.value = false
            flashNotice(t('pixiv.list.end'))
        }
    },
)

// 抽屉打开或切到另一件作品时补一次相关作品；同一件作品只请求一次。
// 本地模式不请求相关作品与评论，并清掉可能残留的在线区块。
watch(
    () => [drawerOpen.value, activeIllustId.value, offline.value] as const,
    ([open, illustId, isOffline]) => {
        if (isOffline) {
            related.value = []
            relatedLoading.value = false
            comments.value = []
            commentLoading.value = false
            return
        }
        if (!open || illustId === '') {
            return
        }
        void loadRelated(illustId)
        void loadComments(illustId)
    },
    { immediate: true },
)

onMounted(() => {
    window.addEventListener('keydown', onKeydown)
    // 下载速度只在真正下载时每 300ms 读一次采样，其余时间保持上一次读数。
    speedTimer = setInterval(() => {
        if (pageLoading.value) {
            updateLoadSpeed()
        }
    }, 300)
})

onBeforeUnmount(() => {
    window.removeEventListener('keydown', onKeydown)
    if (speedTimer !== undefined) {
        clearInterval(speedTimer)
        speedTimer = undefined
    }
    disposeSurface()
    if (noticeTimer !== undefined) {
        window.clearTimeout(noticeTimer)
        noticeTimer = undefined
    }
})
</script>

<template>
    <ViewerShell
        :open="Boolean(props.illustId)"
        :label="title || t('pixiv.viewer.title')"
        root-class="pixiv-viewer"
        transition="pixiv-viewer"
        :close-on-esc="!drawerOpen && !helpOpen"
        :close-on-backdrop="!drawerOpen"
        @close="emit('close')"
        @backdrop-click="onBackdropClick"
    >
        <template #backdrop>
            <div class="pixiv-viewer__backdrop" :style="backdropStyle" aria-hidden="true" />
            <div class="pixiv-viewer__veil" aria-hidden="true" />
        </template>

        <ViewerChrome
            window-drag
            window-controls
            :zoom="Math.round(scale * 100)"
            :fit-mode="fitMode"
            :capabilities="chromeCapabilities"
            :zoom-locked="zoomLocked"
            :animation-playing="playerEl?.playing ?? true"
            :animation-speed="playerEl?.speed ?? 1"
            :media-id="mediaLabel"
            :position="`${String(pageIndex)} / ${String(pageCount)}`"
            :hint="hint"
            :info-active="drawerOpen"
            :tags-active="drawerOpen"
            @zoom-in="zoomBy(VIEWER_ZOOM_FACTOR)"
            @zoom-out="zoomBy(1 / VIEWER_ZOOM_FACTOR)"
            @zoom-fit="resetZoom"
            @zoom-change="onZoomPercent"
            @fit-mode="setFitMode"
            @toggle-zoom-lock="toggleZoomLock"
            @toggle-animation="toggleAnimation"
            @cycle-animation-speed="cycleAnimationSpeed"
            @help="helpOpen = true"
            @save="requestDownload"
            @info="toggleDrawer"
            @tags="toggleDrawer"
            @close="emit('close')"
        >
            <template #window-controls>
                <ViewerWindowControls />
            </template>
        </ViewerChrome>

        <div v-if="notification" class="pixiv-viewer__alerts" role="alert">
            <p class="pixiv-viewer__alert">{{ notification }}</p>
            <PxButton
                v-if="notificationRetry"
                class="pixiv-viewer__alert-retry"
                size="small"
                type="text"
                @click="retry"
            >
                {{ t('common.retry') }}
            </PxButton>
        </div>

        <!-- 队列到底时的短提示：不打断当前画面，只在舞台底部闪一下。 -->
        <Transition name="pixiv-notice">
            <p v-if="queueNotice" class="pixiv-viewer__notice" role="status">
                {{ queueNotice }}
            </p>
        </Transition>

        <div ref="stageRef" class="pixiv-viewer__stage">
            <!-- 左右两个透明点击区：作品内翻页，到头后切队列里的上一件/下一件。 -->
            <div
                class="pixiv-viewer__edge pixiv-viewer__edge--prev"
                :class="{ 'pixiv-viewer__edge--disabled': !hasPrev }"
                role="button"
                :aria-label="t('pixiv.viewer.prevPage')"
                :aria-disabled="!hasPrev"
                :title="t('pixiv.viewer.prevPage')"
                @click="prevPage"
            />
            <div
                class="pixiv-viewer__edge pixiv-viewer__edge--next"
                :class="{ 'pixiv-viewer__edge--disabled': !hasNext }"
                role="button"
                :aria-label="t('pixiv.viewer.nextPage')"
                :aria-disabled="!hasNext"
                :title="t('pixiv.viewer.nextPage')"
                @click="nextPage"
            />

            <div
                class="pixiv-viewer__canvas"
                :class="{ 'pixiv-viewer__canvas--zoomed': scale > 1 }"
                @wheel.prevent="onWheel"
                @dblclick="onDoubleClick"
                @click="onStageClick"
                @pointerdown="onPointerDown"
            >
                <AnimatedImagePlayer
                    v-if="pageUrl"
                    ref="playerEl"
                    class="pixiv-viewer__image"
                    :class="{
                        'pixiv-viewer__image--loaded': imageLoaded,
                        'pixiv-viewer__image--dragging': dragging,
                    }"
                    :src="pageUrl"
                    :label="title"
                    @load="onImageLoad"
                />
                <!-- 等待期占位：可代理时画环形进度，否则显示文字。 -->
                <span
                    v-else-if="pageLoading && ringVisible"
                    class="pixiv-viewer__meter"
                    role="status"
                    :aria-label="t('common.loading')"
                >
                    <span class="pixiv-viewer__ring">
                        <PixivThumbRing
                            :status="ringStatus"
                            :progress="ringProgress"
                            :size="64"
                            :fading="ringFading"
                            :retry-label="t('pixiv.thumb.retry')"
                            @retry="retry"
                        />
                    </span>
                    <span v-if="speedText" class="pixiv-viewer__speed">{{ speedText }}</span>
                </span>
                <span v-else-if="pageLoading" class="pixiv-viewer__status" role="status">
                    {{ queueLoading ? t('pixiv.viewer.queueLoading') : t('common.loading') }}
                </span>
                <div v-else-if="queueLoading" class="pixiv-viewer__status" role="status">
                    <span class="pixiv-viewer__skeleton" aria-hidden="true"></span>
                    <span>{{ t('pixiv.viewer.queueLoading') }}</span>
                </div>
                <!-- 三级回退全部失败：给出可读原因与两条出口，绝不白屏。 -->
                <div v-else-if="failure" class="pixiv-viewer__fallback" role="status">
                    <PxIcon name="picture" :size="24" />
                    <p class="pixiv-viewer__fallback-title">
                        {{ t('pixiv.viewer.pageMissing') }}
                    </p>
                    <p class="pixiv-viewer__fallback-hint">{{ failure }}</p>
                    <div class="pixiv-viewer__fallback-actions">
                        <PxButton type="primary" size="small" @click="retry">
                            {{ t('common.retry') }}
                        </PxButton>
                        <PxButton size="small" @click="requestDownload">
                            {{ t('pixiv.download.title') }}
                        </PxButton>
                    </div>
                </div>
                <span v-else-if="detailError" class="pixiv-viewer__status" role="alert">
                    {{ detailError }}
                </span>
                <span v-else-if="detailLoading" class="pixiv-viewer__status" role="status">
                    {{ t('common.loading') }}
                </span>
            </div>
        </div>

        <Transition name="pixiv-drawer">
            <ViewerDetailPanel
                v-if="drawerOpen"
                class="pixiv-viewer__drawer"
                media
                :title="t('pixiv.panel.title')"
                :close-label="t('common.close')"
                @close="drawerOpen = false"
            >
                <div class="pixiv-drawer__section">
                    <span class="pixiv-drawer__work">{{ title || '—' }}</span>
                    <dl class="pixiv-drawer__meta">
                        <div class="pixiv-drawer__row">
                            <dt>{{ t('pixiv.panel.author') }}</dt>
                            <dd>{{ userName || '—' }}</dd>
                        </div>
                        <div class="pixiv-drawer__row">
                            <dt>{{ t('pixiv.panel.illustId') }}</dt>
                            <dd class="px-selectable">{{ activeIllustId }}</dd>
                        </div>
                    </dl>
                    <p class="pixiv-drawer__line">
                        {{
                            t('pixiv.panel.pageOf', {
                                current: pageIndex,
                                total: pageCount,
                            })
                        }}
                    </p>
                    <div class="pixiv-drawer__actions">
                        <!-- 收藏为次要按钮：未登录时置灰而非隐藏，已收藏走强调色描边。 -->
                        <PxButton
                            class="pixiv-btn pixiv-btn--follow"
                            size="small"
                            :class="{ 'pixiv-btn--on': bookmarked }"
                            :loading="bookmarkBusy"
                            :disabled="!bookmarkReady || bookmarkBusy"
                            :aria-pressed="bookmarked"
                            @click="toggleBookmark"
                        >
                            <PxIcon :name="bookmarked ? 'star-filled' : 'star'" :size="14" />
                            <span class="pixiv-btn__text">
                                {{
                                    bookmarked
                                        ? t('pixiv.viewer.unbookmark')
                                        : t('pixiv.viewer.bookmark')
                                }}
                            </span>
                        </PxButton>
                        <!-- 查看作者页 = 中性描边次要按钮，不用纯文字。 -->
                        <PxButton
                            class="pixiv-btn pixiv-btn--author"
                            size="small"
                            :disabled="authorKey === ''"
                            @click="openAuthorPage"
                        >
                            <span class="pixiv-btn__text">
                                {{ t('pixiv.author.openPage') }}
                            </span>
                        </PxButton>
                        <PxButton
                            v-if="isUgoira"
                            size="small"
                            type="text"
                            @click="ugoiraOpen = true"
                        >
                            {{ t('pixiv.playUgoira') }}
                        </PxButton>
                    </div>
                </div>

                <ViewerDetailSection
                    v-if="
                        detailType || detailSize || detailPublished || detailSeries || detailStats
                    "
                    media
                    :title="t('pixiv.detail.section')"
                >
                    <dl class="pixiv-drawer__meta">
                        <div v-if="detailType" class="pixiv-drawer__row">
                            <dt>{{ t('pixiv.detail.type') }}</dt>
                            <dd>{{ detailType }}</dd>
                        </div>
                        <div v-if="detailSize" class="pixiv-drawer__row">
                            <dt>{{ t('pixiv.detail.size') }}</dt>
                            <dd class="px-num">{{ detailSize }}</dd>
                        </div>
                        <div v-if="detailPublished" class="pixiv-drawer__row">
                            <dt>{{ t('pixiv.detail.published') }}</dt>
                            <dd>{{ detailPublished }}</dd>
                        </div>
                        <div v-if="detailSeries" class="pixiv-drawer__row">
                            <dt>{{ t('pixiv.detail.series') }}</dt>
                            <dd>
                                <button
                                    type="button"
                                    class="pixiv-drawer__link"
                                    @click="openSeries"
                                >
                                    {{ detailSeries }}
                                </button>
                            </dd>
                        </div>
                    </dl>
                    <p v-if="detailStats" class="pixiv-drawer__line px-num">
                        {{ detailStats }}
                    </p>
                    <p
                        v-if="detailDescription"
                        class="pixiv-drawer__line pixiv-drawer__description"
                    >
                        {{ detailDescription }}
                    </p>
                </ViewerDetailSection>
                <PixivAuthorCard
                    v-if="authorKey !== ''"
                    :author-key="authorKey"
                    :illust-id="activeIllustId"
                    :name="userName"
                    @navigate="openAuthorPage"
                />

                <!-- 本地库命中：只读本地数据，未下载的作品不出现这块。 -->
                <ViewerDetailSection
                    v-if="localSource"
                    media
                    :title="t('pixiv.viewer.localSource')"
                >
                    <p class="pixiv-drawer__line">
                        {{
                            t('pixiv.viewer.localPages', {
                                local: localSource.localPages,
                                total: pageCount,
                            })
                        }}
                        <template v-if="localSource.assetCount > 0">
                            ·
                            {{ t('pixiv.author.assets', { count: localSource.assetCount }) }}
                        </template>
                    </p>
                    <div class="pixiv-drawer__actions">
                        <PxButton
                            class="pixiv-btn"
                            size="small"
                            :disabled="!localTarget"
                            @click="openLocal"
                        >
                            <span class="pixiv-btn__text">
                                {{ t('pixiv.viewer.openLocal') }}
                            </span>
                        </PxButton>
                    </div>
                </ViewerDetailSection>

                <ViewerDetailSection media :title="t('pixiv.panel.pageList')">
                    <div class="pixiv-drawer__pages">
                        <PxButton
                            v-for="page in pageCount"
                            :key="page"
                            size="small"
                            :type="page === pageIndex ? 'primary' : 'text'"
                            :aria-pressed="page === pageIndex"
                            @click="goToPage(page)"
                        >
                            {{ page }}
                        </PxButton>
                    </div>
                    <p v-if="thumbOnly" class="pixiv-drawer__hint">
                        {{ t('pixiv.viewer.thumbOnly') }}
                    </p>
                </ViewerDetailSection>

                <!-- 相关作品：上游按标签与系列推荐，点击直接在同一查看器里切换。 -->
                <ViewerDetailSection
                    v-if="!offline && (relatedLoading || related.length > 0)"
                    media
                    :title="t('pixiv.related.title')"
                >
                    <p v-if="relatedLoading" class="pixiv-drawer__hint">
                        {{ t('common.loading') }}
                    </p>
                    <div v-else class="pixiv-drawer__related">
                        <button
                            v-for="item in related"
                            :key="item.illustId"
                            type="button"
                            class="pixiv-drawer__related-item"
                            :title="item.title"
                            @click="emit('open-related', item)"
                        >
                            <span class="pixiv-drawer__related-thumb">
                                <PixivRemoteThumb
                                    :remote-url="item.thumbUrl"
                                    usage="thumb"
                                    eager
                                    :show-ring="false"
                                />
                            </span>
                            <span class="pixiv-drawer__related-name">{{ item.title }}</span>
                        </button>
                    </div>
                </ViewerDetailSection>

                <!-- 评论：首屏 20 条，可继续翻页；输入框直接发送顶层评论。本地模式没有评论可读，整块不渲染。 -->
                <ViewerDetailSection v-if="!offline" media :title="t('pixiv.comments.title')">
                    <p v-if="commentLoading" class="pixiv-drawer__hint">
                        {{ t('common.loading') }}
                    </p>
                    <p v-else-if="commentError" class="pixiv-drawer__hint" role="alert">
                        {{ commentError }}
                    </p>
                    <ul v-else-if="comments.length > 0" class="pixiv-drawer__comments">
                        <li v-for="item in comments" :key="item.id" class="pixiv-drawer__comment">
                            <span class="pixiv-drawer__comment-avatar">
                                <PixivAvatar
                                    :url="item.avatarUrl"
                                    :name="item.userName"
                                    fallback-class="pixiv-drawer__comment-initial"
                                />
                            </span>
                            <div class="pixiv-drawer__comment-body">
                                <span class="pixiv-drawer__comment-head">
                                    <span class="pixiv-drawer__comment-name">{{
                                        item.userName
                                    }}</span>
                                    <time v-if="item.created" class="pixiv-drawer__comment-time">
                                        {{ commentTime(item.created) }}
                                    </time>
                                </span>
                                <p class="pixiv-drawer__comment-text">{{ item.content }}</p>
                            </div>
                        </li>
                    </ul>
                    <p v-else class="pixiv-drawer__hint">{{ t('pixiv.comments.empty') }}</p>
                    <div v-if="commentCursor !== null" class="pixiv-drawer__actions">
                        <PxButton
                            size="small"
                            type="text"
                            :loading="commentMore"
                            @click="loadComments(activeIllustId, true)"
                        >
                            {{ t('pixiv.comments.more') }}
                        </PxButton>
                    </div>
                    <div class="pixiv-drawer__composer">
                        <PxInput
                            v-model="commentDraft"
                            :placeholder="t('pixiv.comments.placeholder')"
                            @keydown.enter="postComment"
                        />
                        <PxButton
                            size="small"
                            :loading="commentPosting"
                            :disabled="commentDraft.trim() === ''"
                            @click="postComment"
                        >
                            {{ t('pixiv.comments.send') }}
                        </PxButton>
                    </div>
                </ViewerDetailSection>

                <div class="pixiv-drawer__section">
                    <ul class="pixiv-drawer__tags">
                        <li v-for="tag in tags" :key="tag">
                            <button
                                type="button"
                                class="pixiv-drawer__tag"
                                @click="emit('tag', tag)"
                            >
                                {{ tag }}
                            </button>
                        </li>
                    </ul>
                    <p v-if="tags.length === 0" class="pixiv-drawer__hint">—</p>
                </div>

                <p class="pixiv-drawer__foot">{{ t('pixiv.panel.localOnly') }}</p>
            </ViewerDetailPanel>
        </Transition>

        <UgoiraPlayer :illust-id="activeIllustId" :open="ugoiraOpen" @close="ugoiraOpen = false" />

        <ViewerHelp :open="helpOpen" :overrides="keybindings.overrides" @close="helpOpen = false" />
    </ViewerShell>
</template>
<style scoped>
/*
 * 与相册查看器同一套骨架：铺满窗口的深色舞台 + 顶部胶囊工具条 + 右侧抽屉。
 * 背景虚化层用当前图自身做底，样式表里的渐变保证无图时也不会留黑洞。
 */
:global(.pixiv-viewer) {
    position: fixed;
    z-index: var(--px-z-overlay);
    display: flex;
    flex-direction: column;
    overflow: hidden;
    background: var(--px-color-media-veil-flat);
    color: var(--px-color-text-on-accent);
    /* 与相册查看器一致：只压暗并模糊身后的内容，不做整屏纯黑。 */
    backdrop-filter: blur(var(--px-media-blur-base)) saturate(var(--px-media-saturate));
    -webkit-backdrop-filter: blur(var(--px-media-blur-base)) saturate(var(--px-media-saturate));
    inset: 0;
}

/*
 * 顶栏胶囊作为窗口拖动区，空白舞台负责点击退出；两者都不与画布上的按钮抢事件。
 * 查看器里其余交互（图片、按钮、输入）由 ViewerChrome 显式复位为 no-drag。
 */
.pixiv-viewer__drag {
    -webkit-app-region: drag;
}

/* 性能模式没有背景模糊，改用高不透明度底色保证可读性。 */
:global(html[data-visuals='performance'] .pixiv-viewer) {
    background: var(--px-color-media-veil-strong);
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
}

.pixiv-viewer__backdrop {
    position: absolute;
    z-index: 0;
    background-color: var(--px-color-media-stage-deep);
    background-image: radial-gradient(
        circle at 50% 38%,
        var(--px-color-media-veil-strong),
        transparent 72%
    );
    background-position: center;
    background-size: cover;
    filter: blur(var(--px-media-blur-veil)) saturate(var(--px-media-saturate));
    opacity: 0.22;
    inset: -64px;
    pointer-events: none;
    transform: scale(1.08);
}

.pixiv-viewer__veil {
    position: absolute;
    z-index: 0;
    /* 与相册查看器一致：只有上下渐变压暗，基底由 .pixiv-viewer 统一给。 */
    background:
        linear-gradient(to bottom, var(--px-color-media-scrim-top), transparent 22%),
        linear-gradient(to top, var(--px-color-media-scrim-bottom), transparent 26%);
    inset: 0;
    pointer-events: none;
}

/* 工具条与相册查看器同构：透明按钮 + 反色前景，避免 AntdvNext 的深色文字。 */
.pixiv-viewer__tools {
    display: flex;
    align-items: center;
    gap: var(--px-space-4);
    min-width: 0;
    overflow-x: auto;
    scrollbar-width: none;
    -webkit-app-region: no-drag;
}

.pixiv-viewer__tools::-webkit-scrollbar {
    display: none;
}

.pixiv-viewer__position,
.pixiv-viewer__zoom {
    flex: 0 0 auto;
    color: var(--px-color-media-ink-2);
    font-size: var(--px-font-size-12);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}

.pixiv-viewer__zoom {
    min-width: 44px;
    text-align: center;
}

/* 顶部提示条：收藏失败、或原图未取到但仍有图可看时出现，不挡主体。 */
.pixiv-viewer__alerts {
    position: absolute;
    z-index: 6;
    top: calc(var(--px-space-40) + var(--px-space-8));
    left: 50%;
    display: flex;
    max-width: min(720px, calc(100% - var(--px-space-32)));
    align-items: center;
    gap: var(--px-space-8);
    padding: var(--px-space-4) var(--px-space-12);
    border: 1px solid var(--px-color-media-line-strong);
    border-radius: var(--px-radius-16);
    background: var(--px-color-media-panel-soft);
    color: var(--px-color-danger-fg);
    backdrop-filter: blur(var(--px-media-blur-base));
    transform: translateX(-50%);
}

.pixiv-viewer__alert {
    margin: 0;
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-normal);
}

/* 提示条里的重试：纯文字按钮，反色前景，避免继承按钮组件的深色文字。 */
.pixiv-viewer__alert-retry {
    flex: 0 0 auto;
    color: var(--px-color-media-ink-1);
    font-size: var(--px-font-size-12);
}

.pixiv-viewer__stage {
    position: relative;
    z-index: 1;
    display: flex;
    flex: 1;
    min-height: 0;
    align-items: center;
    justify-content: center;
}

/* 舞台铺满窗口，四周只留 24px 呼吸，不画外框。 */
.pixiv-viewer__canvas {
    position: absolute;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: calc(var(--px-space-40) + var(--px-space-24)) var(--px-space-24)
        calc(var(--px-space-40) + var(--px-space-16));
    overflow: hidden;
    inset: 0;
    touch-action: none;
}

.pixiv-viewer__canvas--zoomed {
    cursor: grab;
}

.pixiv-viewer__canvas--zoomed:active {
    cursor: grabbing;
}

.pixiv-viewer__image {
    max-width: 100%;
    max-height: 100%;
    width: auto;
    height: auto;
    object-fit: contain;
    opacity: 0;
    transform-origin: center;
    transition:
        transform var(--px-motion-fast) var(--px-ease-standard),
        opacity var(--px-motion-base) var(--px-ease-standard);
    user-select: none;
    will-change: transform;
}

.pixiv-viewer__image--loaded {
    opacity: 1;
}

/* 拖动中不做过渡，画面才跟得上指针。 */
.pixiv-viewer__image--dragging {
    transition: none;
}

.pixiv-viewer__status {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: var(--px-space-8);
    color: var(--px-color-media-ink-2);
    font-size: var(--px-font-size-14);
}

/* 进度环需要一个 64px 的定位盒：环自身绝对居中，盒子只负责占位。 */
.pixiv-viewer__ring {
    position: relative;
    display: block;
    width: 64px;
    height: 64px;
}

/* 等待期进度：环与实时下载速度纵向排列。 */
.pixiv-viewer__meter {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: var(--px-space-4);
}

.pixiv-viewer__speed {
    color: var(--px-color-media-ink-2);
    font-size: var(--px-font-size-12);
    font-variant-numeric: tabular-nums;
}

/* 换作品时的占位：一块极轻的呼吸骨架，避免整屏黑一下。 */
.pixiv-viewer__skeleton {
    width: 160px;
    height: 120px;
    border-radius: var(--px-radius-16);
    background: var(--px-color-media-line-strong);
    animation: pixiv-viewer-pulse var(--px-motion-slow) var(--px-ease-standard) infinite alternate;
}

@keyframes pixiv-viewer-pulse {
    from {
        opacity: 0.4;
    }

    to {
        opacity: 0.9;
    }
}

/* 队列到底提示：浮在舞台底部，不占布局也不挡图。 */
.pixiv-viewer__notice {
    position: absolute;
    z-index: 2;
    bottom: calc(var(--px-space-40) + var(--px-space-24));
    left: 50%;
    margin: 0;
    padding: var(--px-space-8) var(--px-space-16);
    border: 1px solid var(--px-color-media-line-strong);
    border-radius: var(--px-radius-20);
    background: var(--px-color-media-panel-strong);
    color: var(--px-color-media-ink-1);
    font-size: var(--px-font-size-12);
    transform: translateX(-50%);
    pointer-events: none;
}

.pixiv-notice-enter-active,
.pixiv-notice-leave-active {
    transition: opacity var(--px-motion-fast) var(--px-ease-standard);
}

.pixiv-notice-enter-from,
.pixiv-notice-leave-to {
    opacity: 0;
}

.pixiv-viewer__fallback {
    display: flex;
    max-width: 360px;
    flex-direction: column;
    align-items: center;
    gap: var(--px-space-8);
    padding: var(--px-space-24);
    border: 1px solid var(--px-color-media-line-strong);
    border-radius: var(--px-radius-20);
    background: var(--px-color-media-panel-strong);
    color: var(--px-color-media-ink-2);
    text-align: center;
}

.pixiv-viewer__fallback-title {
    margin: 0;
    color: var(--px-color-media-ink-1);
    font-size: var(--px-font-size-14);
    font-weight: 600;
}

.pixiv-viewer__fallback-hint {
    margin: 0;
    color: var(--px-color-media-ink-2);
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-normal);
}

.pixiv-viewer__fallback-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: center;
    gap: var(--px-space-8);
}

/* 边缘热区：整条舞台高度可点击翻页。 */
.pixiv-viewer__edge {
    position: absolute;
    z-index: 2;
    top: 0;
    bottom: 0;
    width: 56px;
}

.pixiv-viewer__edge--prev {
    left: 0;
    cursor:
        url('@picturex/renderer/assets/cursor-prev.svg') 16 16,
        w-resize;
}

.pixiv-viewer__edge--next {
    right: 0;
    cursor:
        url('@picturex/renderer/assets/cursor-next.svg') 16 16,
        e-resize;
}

.pixiv-viewer__edge--disabled {
    cursor: default;
}

/* 抽屉与相册查看器同几何：右缘内缩、360 上限、20 圆角。 */
.pixiv-viewer__drawer {
    position: absolute;
    z-index: 5;
    top: calc(var(--px-space-40) + var(--px-space-24));
    right: var(--px-space-16);
    bottom: var(--px-space-16);
    display: flex;
    width: min(360px, calc(100% - var(--px-space-32)));
    flex-direction: column;
    gap: var(--px-space-12);
    padding: var(--px-space-16);
    overflow-y: auto;
    border: 1px solid var(--px-color-media-line-strong);
    border-radius: var(--px-radius-20);
    background: var(--px-color-media-panel-strong);
    color: var(--px-color-text-on-accent);
    backdrop-filter: blur(var(--px-media-blur-thick)) saturate(var(--px-media-saturate));
    box-shadow: var(--px-color-media-shadow-3);
    -webkit-app-region: no-drag;
}

/* 性能模式没有背景模糊，改回高不透明度底板保证对比度。 */
html[data-visuals='performance'] .pixiv-viewer__drawer {
    background: var(--px-color-media-veil-strong);
}

.pixiv-drawer__head {
    display: flex;
    align-items: center;
    gap: var(--px-space-8);
}

.pixiv-drawer__title {
    margin: 0;
    flex: 1 1 auto;
    color: var(--px-color-media-ink-1);
    font-size: var(--px-font-size-16);
    font-weight: 600;
}

.pixiv-drawer__section {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-8);
    padding: var(--px-space-12);
    border: 1px solid var(--px-color-media-line);
    border-radius: var(--px-radius-16);
    background: var(--px-color-media-glass-inner);
}

html[data-visuals='performance'] .pixiv-drawer__section {
    background: var(--px-color-media-veil-strong);
}

/* 标题本身是「在 Pixiv 打开」的入口：用原生按钮，避免继承按钮组件的最小高度。 */
.pixiv-drawer__work {
    padding: 0;
    border: 0;
    background: transparent;
    color: var(--px-color-media-ink-1);
    font-size: var(--px-font-size-14);
    font-weight: 600;
    line-height: 1.4;
    text-align: start;
    cursor: pointer;
    white-space: normal;
}

.pixiv-drawer__work:hover {
    text-decoration: underline;
}

.pixiv-drawer__meta {
    display: flex;
    margin: 0;
    flex-direction: column;
    gap: var(--px-space-4);
}

.pixiv-drawer__row {
    display: flex;
    align-items: baseline;
    gap: var(--px-space-8);
    font-size: var(--px-font-size-12);
    line-height: 1.5;
}

.pixiv-drawer__row dt {
    flex: 0 0 auto;
    color: var(--px-color-media-ink-2);
}

.pixiv-drawer__row dd {
    margin: 0;
    overflow: hidden;
    color: var(--px-color-media-ink-1);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.pixiv-drawer__line,
.pixiv-drawer__hint,
.pixiv-drawer__foot {
    margin: 0;
    color: var(--px-color-media-ink-2);
    font-size: var(--px-font-size-12);
    line-height: 1.6;
}

.pixiv-drawer__foot {
    margin-top: auto;
}

.pixiv-drawer__actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--px-space-8);
}

/*
 * 抽屉里的次要按钮：中性描边 + 深色玻璃底。
 * 收藏未选中为中性、选中为强调色描边 + 实心星标；查看作者页始终保持中性。
 * 不用 primary 实心块，也不用与正文同色的无边框纯文字。
 */
.pixiv-drawer__actions :deep(.pixiv-btn.ant-btn) {
    display: inline-flex;
    align-items: center;
    gap: var(--px-space-4);
    border: 1px solid var(--px-color-media-line-strong);
    border-radius: var(--px-radius-8);
    background: var(--px-color-media-fill);
    color: var(--px-color-media-ink-1);
    font-size: var(--px-font-size-12);
    box-shadow: none;
    transition:
        border-color var(--px-motion-fast) var(--px-ease-standard),
        background var(--px-motion-fast) var(--px-ease-standard);
}

.pixiv-drawer__actions :deep(.pixiv-btn.ant-btn:hover:not(:disabled)) {
    border-color: var(--px-color-media-border-bright);
    background: var(--px-color-media-fill-hover);
    color: var(--px-color-media-ink-1);
}

/* 选中态（已收藏）：强调色描边 + 与品牌色同向的填充。 */
.pixiv-drawer__actions :deep(.pixiv-btn--on.ant-btn) {
    border-color: var(--px-color-brand);
    background: color-mix(in srgb, var(--px-color-brand) 26%, var(--px-color-media-fill));
    color: var(--px-color-media-ink-1);
}

.pixiv-drawer__actions :deep(.pixiv-btn--on.ant-btn:hover:not(:disabled)) {
    border-color: var(--px-color-brand);
    background: color-mix(in srgb, var(--px-color-brand) 34%, var(--px-color-media-fill));
    color: var(--px-color-media-ink-1);
}

/* 禁用态保留描边，只降一档对比度，避免「灰到看不清」。 */
.pixiv-drawer__actions :deep(.pixiv-btn.ant-btn:disabled) {
    border-color: var(--px-color-media-line);
    background: transparent;
    color: var(--px-color-media-ink-2);
    opacity: 0.55;
}

.pixiv-drawer__actions :deep(.pixiv-btn .anticon) {
    color: currentColor;
}

.pixiv-btn__text {
    white-space: nowrap;
}

/* 性能模式没有背景模糊：半透明填充换成不透明抬高底色，保证描边与文字都看得清。 */
html[data-visuals='performance']
    .pixiv-drawer__actions
    :deep(.pixiv-btn.ant-btn:not(.pixiv-btn--on)) {
    background: var(--px-color-media-fill-strong);
}

.pixiv-drawer__pages {
    display: flex;
    flex-wrap: wrap;
    gap: var(--px-space-4);
}

.pixiv-drawer__pages :deep(.ant-btn) {
    min-width: 32px;
    padding-inline: var(--px-space-8);
    border-color: var(--px-color-media-line);
    color: var(--px-color-media-ink-1);
    font-variant-numeric: tabular-nums;
}

/* 相关作品：三列小卡，封面固定 3:4，标题两行截断。 */
.pixiv-drawer__related {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: var(--px-space-8);
}

.pixiv-drawer__related-item {
    display: flex;
    min-width: 0;
    flex-direction: column;
    gap: var(--px-space-4);
    padding: 0;
    border: none;
    background: none;
    color: inherit;
    cursor: pointer;
    text-align: left;
}

.pixiv-drawer__related-thumb {
    position: relative;
    display: block;
    width: 100%;
    aspect-ratio: 3 / 4;
    overflow: hidden;
    border-radius: var(--px-radius-8);
    background: var(--px-color-media-fill);
}

.pixiv-drawer__related-item:hover .pixiv-drawer__related-thumb {
    outline: 1px solid var(--px-color-brand);
}

.pixiv-drawer__related-name {
    display: -webkit-box;
    overflow: hidden;
    color: var(--px-color-media-ink-2);
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-tight);
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
}

/* 评论：头像 28px 固定，正文可换行。 */
.pixiv-drawer__comments {
    display: flex;
    margin: 0;
    padding: 0;
    flex-direction: column;
    gap: var(--px-space-12);
    list-style: none;
}

.pixiv-drawer__comment {
    display: flex;
    align-items: flex-start;
    gap: var(--px-space-8);
}

.pixiv-drawer__comment-avatar {
    position: relative;
    display: block;
    width: 28px;
    height: 28px;
    flex: 0 0 28px;
    overflow: hidden;
    border-radius: var(--px-radius-full);
    background: var(--px-color-media-fill);
}

.pixiv-drawer__comment-initial {
    display: flex;
    width: 100%;
    height: 100%;
    align-items: center;
    justify-content: center;
    color: var(--px-color-media-ink-2);
    font-size: var(--px-font-size-12);
}

.pixiv-drawer__comment-body {
    display: flex;
    min-width: 0;
    flex: 1 1 auto;
    flex-direction: column;
    gap: var(--px-space-2);
}

.pixiv-drawer__comment-head {
    display: flex;
    align-items: baseline;
    gap: var(--px-space-8);
}

.pixiv-drawer__comment-name {
    overflow: hidden;
    color: var(--px-color-media-ink-1);
    font-size: var(--px-font-size-12);
    font-weight: var(--px-font-weight-medium);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.pixiv-drawer__comment-time {
    flex: 0 0 auto;
    color: var(--px-color-media-ink-2);
    font-size: var(--px-font-size-11);
}

.pixiv-drawer__comment-text {
    margin: 0;
    color: var(--px-color-media-ink-2);
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-normal);
    overflow-wrap: anywhere;
}

.pixiv-drawer__composer {
    display: flex;
    align-items: center;
    gap: var(--px-space-8);
    margin-top: var(--px-space-8);
}

.pixiv-drawer__tags {
    display: flex;
    margin: 0;
    padding: 0;
    flex-wrap: wrap;
    gap: var(--px-space-4);
    list-style: none;
}

.pixiv-drawer__tag {
    height: 26px;
    padding: 0 var(--px-space-12);
    border: 1px solid var(--px-color-media-line);
    border-radius: var(--px-radius-full);
    background: var(--px-color-media-veil-flat);
    color: inherit;
    cursor: pointer;
    font-family: inherit;
    font-size: var(--px-font-size-12);
}

.pixiv-drawer__tag:hover {
    border-color: var(--px-color-brand);
}

.pixiv-drawer__tags :deep(.ant-tag) {
    display: inline-flex;
    margin: 0;
    align-items: baseline;
    gap: var(--px-space-4);
    border: 1px solid var(--px-color-media-line);
    border-radius: var(--px-radius-8);
    background: transparent;
    color: var(--px-color-media-ink-1);
    font-size: var(--px-font-size-12);
}

/* 抽屉开合只做透明度与位移，不参与布局。 */
.pixiv-drawer-enter-active,
.pixiv-drawer-leave-active {
    transition:
        opacity 160ms var(--px-ease-standard),
        transform 200ms var(--px-ease-emphasized);
}

.pixiv-drawer-enter-from,
.pixiv-drawer-leave-to {
    opacity: 0;
    transform: translateX(16px) scale(0.98);
}

:global(.pixiv-viewer-enter-active),
:global(.pixiv-viewer-leave-active) {
    transition: opacity var(--px-motion-fast) var(--px-ease-standard);
}

:global(.pixiv-viewer-enter-from),
:global(.pixiv-viewer-leave-to) {
    opacity: 0;
}

/* 减少动效偏好下取消所有过渡与动画。 */
@media (prefers-reduced-motion: reduce) {
    :global(.pixiv-viewer-enter-active),
    :global(.pixiv-viewer-leave-active),
    .pixiv-drawer-enter-active,
    .pixiv-drawer-leave-active {
        transition: none;
    }

    .pixiv-drawer-enter-from,
    .pixiv-drawer-leave-to {
        transform: none;
    }

    .pixiv-viewer__image {
        transition: none;
    }
}

@media (max-width: 599px) {
    .pixiv-viewer__canvas {
        padding: var(--px-space-8);
    }

    .pixiv-viewer__edge {
        width: 40px;
    }

    .pixiv-viewer__position,
    .pixiv-viewer__zoom {
        display: none;
    }

    .pixiv-viewer__drawer {
        top: var(--px-space-8);
        right: var(--px-space-8);
        bottom: var(--px-space-8);
        left: var(--px-space-8);
        width: auto;
    }
}
</style>
