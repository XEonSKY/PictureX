<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { PixivIllustDetail, PixivOnlineWork, PixivWorkDetail } from '../../contracts'
import type { PixivViewerQueueItem } from '../lib/pixiv-viewer'
import { describeIpcError } from '../../util/ipc-error'
import PxButton from '../../design-system/components/PxButton.vue'
import PxIcon from '../../design-system/components/PxIcon.vue'
import UgoiraPlayer from './UgoiraPlayer.vue'
import PixivThumbRing from './PixivThumbRing.vue'
import ViewerChrome from '../../components/viewer/ViewerChrome.vue'
import type { ViewerChromeCapability } from '../../components/viewer/viewer-capabilities'
import ViewerHelp from '../../components/viewer/ViewerHelp.vue'
import PxContextMenu from '../../components/PxContextMenu.vue'
import { getPixivWork } from '../api/pixiv'
import { t } from '../../util/i18n'
import { clampKeybindingStepPx } from '../../util/keybinding-step'
import { requestOpenAsset } from '../../util/navigation'
import { requestOpenPixivAuthor } from '../lib/pixiv-navigation'
import { illustPageUrl } from '../lib/pixiv-detect'
import { buildViewerMenuItems } from '../lib/pixiv-viewer/context-menu'
import { usePreferences } from '../../util/preferences'
import { VIEWER_ZOOM_FACTOR } from '../../util/viewer-zoom'
import { useViewerKeys } from '../../util/viewer/keys'
import ViewerShell from '../../components/viewer/ViewerShell.vue'
import AnimatedImagePlayer from '../../components/viewer/AnimatedImagePlayer.vue'
import { useViewerSurface } from '../../util/viewer/surface'
import { usePixivOfflineMode } from '../lib/pixiv-offline'
import { hotzoneDirection, type HotzoneDirection } from '../../util/viewer/hotzone-pan'
import PixivWorkDetailDrawer from './PixivWorkDetailDrawer.vue'
import { useWorkComments } from '../lib/pixiv-viewer/use-work-comments'
import { useWorkDetail } from '../lib/pixiv-viewer/use-work-detail'
import { useWorkRelated } from '../lib/pixiv-viewer/use-work-related'
import { toUpgradePercent, useWorkPages } from '../lib/pixiv-viewer/use-work-pages'

/** 本地模式：查看器只读本地资产，不请求上游详情/封面。 */
const offline = usePixivOfflineMode()

/**
 * 在线作品查看器：点作品卡直接看图，不再跳相册。
 *
 * 与相册查看器共用同一套外观与手感：深色舞台 + 悬浮胶囊工具条 + 右侧可开合抽屉，
 * 缩放/平移边界来自 lib/viewer-zoom。图片按三级回退取地址，任何一级成功就上屏：
 *
 * 1. 本机已有该页资产时优先原图，缺失时回退 1200 档缩略图（最稳，完全不联网）；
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
/** 上游详情：原图地址与收藏状态都来自它。 */
const online = ref<PixivIllustDetail | null>(null)
/** 右侧抽屉是否展开。 */
const drawerOpen = ref(false)
/** 队列游标：-1 表示单作品模式，不跟随列表前后移动。 */
const cursor = ref(-1)
/** 队列续页请求进行中。 */
const queueLoading = ref(false)
/** 舞台底部的提示文案（例如「已经到底了」）。 */
const queueNotice = ref<string | null>(null)
/** 右键菜单的屏幕坐标；null 表示未打开。 */
const viewerMenu = ref<{ x: number; y: number } | null>(null)
// 换页或换作品时收起菜单：菜单里的「复制」始终针对当前页。
watch(pageIndex, () => {
    viewerMenu.value = null
})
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

/** 当前页本地资产文件名；用于判断本地动图的真实格式。 */
const localPageName = computed<string | null>(() => {
    // 文件名在本地原图解析时写入非响应式 Map；借 pageUrl 变化触发重新读取。
    void pageUrl.value
    const entry = detail.value?.pages[pageIndex.value - 1]
    if (entry?.seq === null || entry?.seq === undefined || !entry.albumId) {
        return null
    }
    return localFileNames.get(`${entry.albumId}:${String(entry.seq)}`) ?? null
})

/**
 * 本地已有动图文件时直接播放本地文件，不再走上游转换。
 *
 * 下载默认会把动图转成 GIF 落到相册；在线查看时此前仍无条件调用转换接口，
 * 离线或未登录时会失败。本地存在该页资产时改由通用动图播放器直接展示。
 */
const isLocalUgoira = computed<boolean>(
    () => isUgoira.value && quality.value === 'local' && pageUrl.value !== null,
)

/** 工具条能力：作品查看器固定提供保存/详情/标签/缩放锁定与关闭。 */
const chromeCapabilities = computed<ViewerChromeCapability[]>(() => {
    const capabilities: ViewerChromeCapability[] = ['lockZoom', 'save', 'info', 'tags']
    // 在线动图由 UgoiraPlayer 自管画布与播放；本地动图与普通图片走通用图片/动图节点，可缩放。
    if (pageUrl.value !== null && (!isUgoira.value || isLocalUgoira.value)) {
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

/** 详情字段派生与收藏状态；模板与抽屉子组件共用同一份数据。 */
const {
    title,
    userName,
    tags,
    detailType,
    detailSize,
    detailPublished,
    detailSeries,
    detailSeriesInfo,
    detailStats,
    detailDescription,
    pageCount,
    authorKey,
    localSource,
    localTarget,
    bookmarked,
    bookmarkReady,
    bookmarkBusy,
    bookmarkError,
    toggleBookmark,
} = useWorkDetail({
    detail,
    online,
    seed,
    pageIndex,
    activePageCount: computed<number>(() => activeItem.value?.pageCount ?? 0),
    illustId: activeIllustId,
})

/** 评论加载、分页与发布。 */
const {
    comments,
    cursor: commentCursor,
    loading: commentLoading,
    more: commentMore,
    error: commentError,
    draft: commentDraft,
    posting: commentPosting,
    load: loadComments,
    post: postComment,
    reset: resetComments,
} = useWorkComments({ illustId: activeIllustId, offline })

/** 右侧抽屉里的相关作品；上游推荐失败时保持为空，不打扰浏览。 */
const {
    related,
    loading: relatedLoading,
    load: loadRelated,
    reset: resetRelated,
} = useWorkRelated({ illustId: activeIllustId, offline })

/** 分页取图：本地、缓存、上游原图与大图逐级回退。 */
const {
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
} = useWorkPages({
    detail,
    seed,
    online,
    offline,
    activeIllustId,
    pageIndex,
    pageCount,
    resetTransform,
    reload: () => load(activeIllustId.value),
})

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

/** 队列之后是否还有数据：决定「下一页」是切作品还是续页。 */
const queueHasNext = computed<boolean>(
    () => cursor.value >= 0 && (cursor.value + 1 < queue.value.length || props.queueHasMore),
)
/** 是否还有上一页：第一页时会退到上一件作品的最后一页。 */
const hasPrev = computed<boolean>(() => pageIndex.value > 1 || cursor.value > 0)
/** 是否还有下一页：作品内下一页，或队列里的下一件。 */
const hasNext = computed<boolean>(() => pageIndex.value < pageCount.value || queueHasNext.value)
/** 是否动图作品：详情优先，详情未到时用队列项的标记。 */
const isUgoira = computed<boolean>(
    () =>
        detail.value?.isUgoira === true ||
        (detail.value === null && activeItem.value?.isUgoira === true),
)
/** 当前是否只拿到缩略图：界面标注「当前仅缩略图」。 */
const thumbOnly = computed<boolean>(
    () =>
        !pageLoading.value &&
        (quality.value === 'thumb' || quality.value === 'local-thumb') &&
        pageUrl.value !== null,
)
/** 当前是否只拿到 1200px 大图：标注「当前为大图」，不当作「仅缩略图」。 */
const largeOnly = computed<boolean>(() => quality.value === 'large' && pageUrl.value !== null)
/**
 * 高清档升级的百分比：只在拿到真实字节进度时有值。
 *
 * 四舍五入到整数并夹在 0–100，避免浮点误差出现 100% 却还没换图。
 */
const upgradePercent = computed<number | null>(() => toUpgradePercent(upgradeProgress.value))

/** 升级进度条文案：原图与 1200 大图分别说明，让用户知道在等什么。 */
const upgradeLabel = computed<string>(() =>
    upgradeTarget.value === 'large'
        ? t('pixiv.viewer.upgradeLarge')
        : t('pixiv.viewer.upgradeOriginal'),
)

/**
 * 进度条右侧读数。
 *
 * 有真实百分比时显示百分数；只有字节采样时退到「已下载多少」；都没有则显示连接中。
 */
const upgradeDetail = computed<string>(() => {
    const percent = upgradePercent.value
    if (percent !== null) {
        return percent + '%'
    }
    return upgradeReceivedText.value || t('pixiv.viewer.upgradePending')
})

/** 占位阶段原图下载百分比。 */
const placeholderPercent = computed<number | null>(() =>
    toUpgradePercent(placeholderProgress.value),
)

/** 底部是否显示下载进度：高清升级或临时缩略图占位等原图。 */
const progressActive = computed<boolean>(() => upgradeActive.value || placeholderActive.value)

/** 底部进度读数：升级与占位共用同一套百分比/字节回退。 */
const progressPercent = computed<number | null>(() =>
    upgradeActive.value ? upgradePercent.value : placeholderPercent.value,
)

/** 进度说明：占位阶段始终说明正在等原图。 */
const progressLabel = computed<string>(() =>
    upgradeActive.value ? upgradeLabel.value : t('pixiv.viewer.upgradeOriginal'),
)

/** 进度右侧读数：优先百分比，其次已下载字节，再回退连接中。 */
const progressDetail = computed<string>(() => {
    if (upgradeActive.value) {
        return upgradeDetail.value
    }
    const percent = placeholderPercent.value
    if (percent !== null) {
        return percent + '%'
    }
    return placeholderReceivedText.value || t('pixiv.viewer.upgradePending')
})

/** 底部元信息的补充提示：大图标记、缩略图标记，或队列里的位置。 */
const hint = computed<string | null>(() => {
    // 正在下载原图或升级高清档时，底部由进度条说明状态，不再重复「仅缩略图」。
    if (progressActive.value) {
        return null
    }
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

/** 评论总数：本地有效统计优先，缺失时降级上游详情。 */
const commentTotal = computed<number | null>(() => {
    const local = detail.value?.stats
    if (local && local.comments > 0) {
        return local.comments
    }
    return online.value?.stats.comments ?? null
})

/** 顶部提示条：收藏失败优先，其次是原图未取到的温和提示。 */
const notification = computed<string | null>(() => bookmarkError.value ?? originalNotice.value)
/** 提示条是否带重试入口：只有原图未取到时给。 */
const notificationRetry = computed<boolean>(
    () => bookmarkError.value === null && originalNotice.value !== null,
)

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
    // 换作品时清掉上一件的页缓存与失败标记，避免串图。
    resetForWork()
    online.value = null
    detail.value = null
    detailError.value = null
    bookmarkError.value = null
    queueLoading.value = false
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
 * 在舞台底部闪现一条提示。
 *
 * @param message 提示文案
 * @returns 无
 */
function flashNotice(message: string): void {
    // 复制/打开的反馈与菜单互斥：菜单开着时闪提示会被遮住。
    viewerMenu.value = null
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
    invalidatePage()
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
 * 图片加载失败：交给取图组合式回退到本地缩略图或低档图。
 *
 * @returns 无
 */
function onImageError(): void {
    handleImageError()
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
 * 把当前页图片复制到系统剪贴板。
 *
 * 地址可能是本机资产（pxasset）、代理缓存（pxcache）或上游原图；
 * 桌面端由主进程解码后写入剪贴板，Web 端走浏览器剪贴板接口。
 *
 * @returns 无
 */
async function copyCurrentImage(): Promise<void> {
    const url = pageUrl.value
    if (url === null) {
        return
    }
    try {
        await window.picturex.app.copyImage(url)
        flashNotice(t('viewer.copied'))
    } catch (caught) {
        const reason = describeIpcError(caught, t('common.error'))
        flashNotice(t('viewer.copyFailed', { reason }))
    }
}

/**
 * 在浏览器里打开当前作品页。
 *
 * @returns 无
 */
async function openInBrowser(): Promise<void> {
    const id = activeIllustId.value
    if (id === '') {
        return
    }
    try {
        await window.picturex.app.openExternal(illustPageUrl(id))
    } catch (caught) {
        flashNotice(describeIpcError(caught, t('common.error')))
    }
}

/** 右键菜单条目：有无图片、是否动图与是否本地模式共同决定可用入口。 */
const viewerMenuItems = computed(() =>
    buildViewerMenuItems({
        hasImage: pageUrl.value !== null,
        isUgoira: isUgoira.value,
        offline: offline.value,
        t: (key) => t(key),
    }),
)

/**
 * 在指针位置打开右键菜单。
 *
 * @param event 鼠标事件
 * @returns 无
 */
function onCanvasContextMenu(event: MouseEvent): void {
    // 没有图片时保留浏览器/系统默认菜单（如检查元素），不弹空菜单。
    if (pageUrl.value === null) {
        return
    }
    event.preventDefault()
    viewerMenu.value = { x: event.clientX, y: event.clientY }
}

/**
 * 处理右键菜单选择。
 *
 * @param key 菜单项键
 * @returns 无
 */
function onMenuSelect(key: string): void {
    if (key === 'copy') {
        void copyCurrentImage()
        return
    }
    if (key === 'browser') {
        void openInBrowser()
        return
    }
    if (key === 'download') {
        requestDownload()
    }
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
    // 点在图片/画布上不关闭；点在图片外的空白处则退出查看器。
    const target = event.target
    if (target instanceof HTMLImageElement || target instanceof HTMLVideoElement) {
        return
    }
    if (drawerOpen.value) {
        drawerOpen.value = false
        return
    }
    emit('close')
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

/** 推荐作品区块是否已经进入过视口；切作品时据此决定要不要重新请求。 */
const relatedVisible = ref(false)

/**
 * 抽屉滚动到推荐作品区块：此时才按需请求上游。
 *
 * @returns 无
 */
function onRelatedVisible(): void {
    relatedVisible.value = true
    if (!drawerOpen.value || offline.value || activeIllustId.value === '') {
        return
    }
    void loadRelated(activeIllustId.value)
}

// 抽屉打开时只读评论；推荐作品等滚到底部再请求，打开抽屉不打上游。
// 本地模式不请求相关作品与评论，并清掉可能残留的在线区块。
watch(
    () => [drawerOpen.value, activeIllustId.value, offline.value] as const,
    ([open, illustId, isOffline]) => {
        if (isOffline) {
            resetRelated()
            resetComments()
            relatedVisible.value = false
            return
        }
        if (!open) {
            relatedVisible.value = false
            return
        }
        if (illustId === '') {
            return
        }
        void loadComments(illustId)
        if (relatedVisible.value) {
            void loadRelated(illustId)
        }
    },
    { immediate: true },
)

onMounted(() => {
    window.addEventListener('keydown', onKeydown)
})

onBeforeUnmount(() => {
    window.removeEventListener('keydown', onKeydown)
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
            window-close
            :zoom="Math.round(scale * 100)"
            :fit-mode="fitMode"
            :capabilities="chromeCapabilities"
            :zoom-locked="zoomLocked"
            :animation-playing="playerEl?.playing ?? true"
            :animation-speed="playerEl?.speed ?? 1"
            :media-id="mediaLabel"
            :position="`${String(pageIndex)} / ${String(pageCount)}`"
            :hint="hint"
            :progress-active="progressActive"
            :progress="progressPercent"
            :progress-label="progressLabel"
            :progress-detail="progressDetail"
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
            @save="requestDownload"
            @info="toggleDrawer"
            @tags="toggleDrawer"
            @close="emit('close')"
        />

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
                tabindex="0"
                :aria-label="t('pixiv.viewer.prevPage')"
                :aria-disabled="!hasPrev"
                :title="t('pixiv.viewer.prevPage')"
                @click="prevPage"
                @keydown.enter.prevent="prevPage"
                @keydown.space.prevent="prevPage"
            />
            <div
                class="pixiv-viewer__edge pixiv-viewer__edge--next"
                :class="{ 'pixiv-viewer__edge--disabled': !hasNext }"
                role="button"
                tabindex="0"
                :aria-label="t('pixiv.viewer.nextPage')"
                :aria-disabled="!hasNext"
                :title="t('pixiv.viewer.nextPage')"
                @click="nextPage"
                @keydown.enter.prevent="nextPage"
                @keydown.space.prevent="nextPage"
            />

            <div
                class="pixiv-viewer__canvas"
                :class="{ 'pixiv-viewer__canvas--zoomed': scale > 1 }"
                role="img"
                :aria-label="title"
                @wheel.prevent="onWheel"
                @dblclick="onDoubleClick"
                @click="onStageClick"
                @pointerdown="onPointerDown"
                @contextmenu="onCanvasContextMenu"
            >
                <!-- 在线动图打开即转：封面先上屏，转换完成直接播放，失败给重试入口。 -->
                <UgoiraPlayer
                    v-if="isUgoira && activeIllustId && !isLocalUgoira"
                    :illust-id="activeIllustId"
                    :active="Boolean(props.illustId)"
                    :cover-url="pageUrl"
                    :label="title"
                />
                <template v-else>
                    <AnimatedImagePlayer
                        v-if="pageUrl"
                        ref="playerEl"
                        class="pixiv-viewer__image"
                        :class="{
                            'pixiv-viewer__image--loaded': imageLoaded,
                            'pixiv-viewer__image--dragging': dragging,
                        }"
                        :src="pageUrl"
                        :filename="localPageName"
                        :label="title"
                        @load="onImageLoad"
                        @error="onImageError"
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
                </template>
            </div>
        </div>

        <Transition name="pixiv-drawer">
            <PixivWorkDetailDrawer
                v-if="drawerOpen"
                v-model:comment-draft="commentDraft"
                :title="title"
                :user-name="userName"
                :illust-id="activeIllustId"
                :page-index="pageIndex"
                :page-count="pageCount"
                :bookmarked="bookmarked"
                :bookmark-busy="bookmarkBusy"
                :bookmark-ready="bookmarkReady"
                :author-key="authorKey"
                :detail-type="detailType"
                :detail-size="detailSize"
                :detail-published="detailPublished"
                :detail-series="detailSeries"
                :detail-stats="detailStats"
                :detail-description="detailDescription"
                :local-source="localSource"
                :local-target="localTarget"
                :thumb-only="thumbOnly"
                :related="related"
                :related-loading="relatedLoading"
                :offline="offline"
                :tags="tags"
                :comments="comments"
                :comment-total="commentTotal"
                :comment-cursor="commentCursor"
                :comment-loading="commentLoading"
                :comment-more="commentMore"
                :comment-error="commentError"
                :comment-posting="commentPosting"
                @close="drawerOpen = false"
                @toggle-bookmark="toggleBookmark"
                @open-author="openAuthorPage"
                @open-series="openSeries"
                @open-local="openLocal"
                @select-page="goToPage"
                @open-related="emit('open-related', $event)"
                @tag="emit('tag', $event)"
                @comments-open="loadComments(activeIllustId)"
                @comments-more="loadComments(activeIllustId, true)"
                @comments-post="postComment"
                @related-visible="onRelatedVisible"
            />
        </Transition>

        <ViewerHelp :open="helpOpen" :overrides="keybindings.overrides" @close="helpOpen = false" />

        <!-- 右键菜单：复制当前页、去浏览器看作品页、下载到本地。 -->
        <PxContextMenu
            :open="viewerMenu !== null"
            :x="viewerMenu?.x ?? 0"
            :y="viewerMenu?.y ?? 0"
            :items="viewerMenuItems"
            @select="onMenuSelect"
            @close="viewerMenu = null"
        />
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
    line-height: 18px;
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
    line-height: 18px;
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

/* 舞台铺满窗口，四周只留 24px 呼吸，不画外框；抽屉展开时画布右边界收窄让图片退避。 */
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
    transition: right 220ms var(--px-ease-emphasized);
}

.pixiv-viewer--drawer .pixiv-viewer__canvas {
    right: min(392px, calc(100% - var(--px-space-32)));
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
    line-height: 20px;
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
    line-height: 18px;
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
    line-height: 18px;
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
    line-height: 20px;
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
        url('../../assets/cursor-prev.svg') 16 16,
        w-resize;
}

.pixiv-viewer__edge--next {
    right: 0;
    cursor:
        url('../../assets/cursor-next.svg') 16 16,
        e-resize;
}

.pixiv-viewer__edge--disabled {
    cursor: default;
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

    .pixiv-viewer__image,
    .pixiv-viewer__canvas {
        transition: none;
    }
}

@media (max-width: 599px) {
    .pixiv-viewer__canvas {
        padding: var(--px-space-8);
    }

    .pixiv-viewer--drawer .pixiv-viewer__canvas {
        right: 0;
    }

    .pixiv-viewer__edge {
        width: 40px;
    }

    .pixiv-viewer__position,
    .pixiv-viewer__zoom {
        display: none;
    }
}
</style>
