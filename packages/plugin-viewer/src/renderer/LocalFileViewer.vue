<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { OpenFileRequest, ViewerMedia, ViewerMediaState } from '@picturex/contracts'
import { PxIcon } from '@xeonsky/app-ui'
import { linkExternalFile } from '@picturex/renderer/lib/api/albums'
import { tagAlbumAssets } from '@picturex/renderer/lib/api/ai'
import { copyAssetToAlbum, removeAsset, setAssetFavorite } from '@picturex/renderer/lib/api/assets'
import { t } from '@picturex/renderer/lib/i18n'
import { matchedViewerPanels } from '@picturex/renderer/lib/plugin-registry'
import { useStandaloneViewerWindow } from './viewer-window'
import { useEditorFrame } from '@picturex/renderer/lib/use-editor-frame'
import type { CropRotation } from '@picturex/renderer/lib/crop-geometry'
import { VIEWER_ZOOM_FACTOR } from '@picturex/renderer/lib/viewer-zoom'
import { useViewerSurface } from '@picturex/renderer/lib/viewer/surface'
import { useWindowFullscreen } from '@picturex/renderer/lib/viewer/fullscreen'
import { viewerActionMatches } from '@picturex/renderer/lib/viewer/keys'
import { usePreferences } from '@picturex/renderer/lib/preferences'
import ViewerInfoPanel from '@picturex/renderer/components/ViewerInfoPanel.vue'
import ViewerTagPanel from '@picturex/renderer/components/ViewerTagPanel.vue'
import MediaFileInfoPanel from '@picturex/renderer/components/viewer/MediaFileInfoPanel.vue'
import ViewerEditor from '@picturex/renderer/components/viewer/ViewerEditor.vue'
import SaveAsDialog from '@picturex/renderer/components/viewer/SaveAsDialog.vue'
import VideoPlayer from '@picturex/renderer/components/VideoPlayer.vue'
import ViewerDropLayer from './ViewerDropLayer.vue'
import ViewerHelp from '@picturex/renderer/components/viewer/ViewerHelp.vue'
import PxContextMenu from '@picturex/renderer/components/PxContextMenu.vue'
import type { PxMenuItem } from '@xeonsky/app-ui'
import ViewerChrome from '@picturex/renderer/components/viewer/ViewerChrome.vue'
import type { ViewerChromeCapability } from '@picturex/renderer/components/viewer/viewer-capabilities'
import ViewerShell from '@picturex/renderer/components/viewer/ViewerShell.vue'
import AnimatedImagePlayer from '@picturex/renderer/components/viewer/AnimatedImagePlayer.vue'
import { naturalWidthOf, naturalHeightOf } from '@picturex/renderer/lib/viewer/media-size'
import ViewerWindowControls from '@picturex/renderer/components/ViewerWindowControls.vue'
import { describeIpcError } from '@picturex/renderer/lib/ipc-error'
import { ensureModelStatus, useModelStatus } from '@picturex/renderer/lib/model-status'

/**
 * 外部文件查看器窗口。
 *
 * 一个窗口只承载一个媒体：拖入文件会替换当前媒体（由主进程重签地址后广播），
 * 不再有标签页列表。拖入主窗口的文件由主进程各开一个窗口。
 */
const props = defineProps<{
    /** 创建窗口时传入的初始文件，主进程状态不可用时作为兜底。 */
    file: OpenFileRequest
}>()

const emit = defineEmits<{
    /** 关闭窗口。 */
    close: []
}>()

/** 视频扩展名，只在主进程状态不可用时用于兜底判断媒体类型。 */
const videoExtensions = new Set(['mp4', 'mov', 'webm', 'mkv'])

/** 当前展示的媒体。 */
const media = ref<ViewerMedia | null>(null)

/** 当前媒体是否为视频。 */
const isVideo = computed(() => media.value?.kind === 'video')

/** 已关联资产可用的插件扩展抽屉。 */
const matchedPanels = computed(() => {
    const asset = linkedAsset.value
    const item = media.value
    if (!asset || !item || item.kind === 'video') {
        return []
    }
    return matchedViewerPanels({
        albumId: asset.albumId,
        seq: asset.seq,
        filename: item.name,
        kind: item.kind,
    })
})

/** 当前抽屉对应的插件面板。 */
const activePanel = computed(
    () => matchedPanels.value.find((panel) => panel.key === drawer.value) ?? null,
)

/** 缩放/平移/旋转状态机；相册、独立文件与插件查看器共用一份实现。 */
/** 渲染层共享偏好：键位表由设置页维护。 */
const { keybindings } = usePreferences()

const surface = useViewerSurface({
    image: () => imageEl.value,
    stage: () => stageEl.value,
    canPan: () => !isVideo.value && !editing.value,
    canZoom: () => !isVideo.value && !editing.value,
    onSwipe: (direction) => {
        void stepMedia(direction)
    },
})

const {
    scale,
    rotation,
    dragging,
    fitMode,
    setScale,
    setFitMode,
    zoomBy,
    rotate,
    syncTransform,
    onWheel,
    onDoubleClick,
    onPointerDown,
    dispose: disposeSurface,
} = surface

/** 恢复到 100%、居中并清零旋转。 */
function resetView(): void {
    surface.reset()
    surface.resetRotation()
}

/** 缩放锁定：开启后换图保留倍率与旋转，只把平移归零。 */
const zoomLocked = ref(false)

/** 幻灯片：5 秒一张，到末尾自动停；与内置查看器同一节奏。 */
const slideshow = ref(false)
/** 幻灯片定时器。 */
let slideshowTimer: ReturnType<typeof setInterval> | null = null

/** 是否还有下一张。 */
const canStepForward = computed<boolean>(() => siblingIndex.value < siblingCount.value - 1)

/** 停止幻灯片。 */
function stopSlideshow(): void {
    slideshow.value = false
    if (slideshowTimer !== null) {
        clearInterval(slideshowTimer)
        slideshowTimer = null
    }
}

/** 切换幻灯片。 */
function toggleSlideshow(): void {
    if (slideshow.value) {
        stopSlideshow()
        return
    }
    if (!canStepForward.value) {
        return
    }
    slideshow.value = true
    slideshowTimer = setInterval(() => {
        if (!canStepForward.value) {
            stopSlideshow()
            return
        }
        void stepMedia(1)
    }, 5000)
}

/** 切换缩放锁定。 */
function toggleZoomLock(): void {
    zoomLocked.value = !zoomLocked.value
}

/** 换媒体时重置视图；锁定开启时只归零平移，与内置查看器一致。 */
function resetTransform(): void {
    if (zoomLocked.value) {
        surface.setPan(0, 0)
        return
    }
    resetView()
}

/** 键位帮助浮层。 */
const helpOpen = ref(false)

/**
 * 应用工具条输入框里键入的缩放百分比。
 *
 * @param percent 百分比数值（100 表示 1 倍）
 * @returns 无
 */
function onZoomPercent(percent: number): void {
    setScale(percent / 100)
}

/** 编辑器开关。 */
const editorOpen = ref(false)
/** 编辑期间临时切回查看模式。 */
const editorSuspended = ref(false)
/** 真正处于编辑交互。 */
const editing = computed(() => editorOpen.value && !editorSuspended.value)
/** 另存为对话框开关。 */
const saveAsOpen = ref(false)
/** 编辑结果；有值时另存为写它而不是原文件。 */
const editedBlob = ref<Blob | null>(null)
/** 编辑结果的扩展名与尺寸，另存为据此命名。 */
const editedExtension = ref('png')
const editedSize = ref<{ width: number; height: number } | null>(null)
/** 正在写盘。 */
const savingEdit = ref(false)
/** 一次性提示。 */
const notice = ref<string | null>(null)
let noticeTimer: ReturnType<typeof setTimeout> | null = null

/** 当前真正显示的图片地址：解码完成后才换，避免切换时闪白。 */
const displayUrl = ref<string | null>(null)
/** 图片是否已经画出过一帧；只在首次加载前透明。 */
const imageLoaded = ref(false)

/** 当前媒体在同目录兄弟列表中的位置。 */
const siblingIndex = ref(0)
const siblingCount = ref(1)

/**
 * 一次拖入多个文件时，在渲染层维护的兄弟列表。
 *
 * 主进程的 openPaths 只取第一个文件、兄弟列表按目录重建；为了让「拖入多张」
 * 真正能在这些文件之间前后翻页，这里记住投放顺序，翻页时继续走同一个
 * openPaths API，只把目标换成列表里的下一个文件。限制：列表只包含本次投放的
 * 文件，不合并目录里的其它媒体；再次拖入单张或重新打开窗口即回到主进程列表。
 */
const droppedSiblings = ref<string[]>([])
/** 拖入列表里的当前位置。 */
const droppedIndex = ref(0)

/** 位置标签；只有一张时隐藏。 */
const siblingLabel = computed(() => {
    const dropped = droppedSiblings.value
    if (dropped.length > 1) {
        return `${String(droppedIndex.value + 1)} / ${String(dropped.length)}`
    }
    return siblingCount.value > 1
        ? `${String(siblingIndex.value + 1)} / ${String(siblingCount.value)}`
        : null
})

/** 背景铺底：图片用自身画面，视频没有可用帧时回落主题渐变。 */
const backdropStyle = computed<Record<string, string>>(() => {
    const url = isVideo.value ? null : displayUrl.value
    return { backgroundImage: url ? 'url("' + url + '")' : 'none' }
})

/** 图片节点与舞台节点：平移边界与尺寸换算都靠它们。 */
/** 动图播放器实例：解码后由它返回画布节点。 */
const playerEl = ref<InstanceType<typeof AnimatedImagePlayer> | null>(null)
/** 当前承载画面变换的节点；动图解码后是画布，其余情况是原生图片。 */
const imageEl = computed<HTMLElement | null>(() => playerEl.value?.image ?? null)
const stageEl = ref<HTMLElement | null>(null)

/** 编辑画布的落位：与当前图片同位置、同尺寸。 */
const editorFrame = useEditorFrame(imageEl, stageEl, editorOpen)
/** 进入编辑时的朝向，与查看器当前的旋转保持一致。 */
const editorRotation = computed<CropRotation>(
    () => (((rotation.value % 360) + 360) % 360) as CropRotation,
)

/** 换图令牌：慢解码返回时丢弃已过期的结果。 */
let loadToken = 0

/** 视频播放器实例：独立窗口里也要把方向键等快捷键交给它。 */
const videoPlayer = ref<{ handleKey: (event: KeyboardEvent) => boolean } | null>(null)
/** 画面尺寸与时长，供详情面板展示。 */
const mediaInfo = ref({ width: 0, height: 0, durationMs: 0, previewUrl: null as string | null })
/** 视频实时统计；图片为 null。 */
const videoStats = ref<{
    decodedFrames: number
    droppedFrames: number
    bufferedAheadMs: number
    fps: number
} | null>(null)

/**
 * 视频实时统计更新。
 *
 * @param stats 播放器上报的统计
 * @returns 无
 */
function onVideoStats(stats: {
    decodedFrames: number
    droppedFrames: number
    bufferedAheadMs: number
    fps: number
}): void {
    videoStats.value = stats
}

/** 是否处于系统全屏：全屏时收掉舞台留白；状态与切换统一走共享钩子。 */
const {
    isFullscreen,
    sync: syncFullscreen,
    toggle: toggleWindowFullscreen,
} = useWindowFullscreen({
    onChange: (fullscreen) => {
        chromeVisible.value = true
        if (fullscreen) {
            showChrome()
        } else {
            clearChromeTimer()
        }
    },
})
/** 全屏时顶部栏是否可见：指针静止后自动隐藏，只留画面与窗口三键。 */
const chromeVisible = ref(true)
/** 顶部栏自动隐藏计时器。 */
let chromeTimer: ReturnType<typeof setTimeout> | null = null
/** 全屏下顶部栏的空闲隐藏时长。 */
const chromeIdleMs = 2500

/**
 * 全屏下显示顶部栏并重置隐藏计时。
 *
 * @returns 无
 */
function showChrome(): void {
    if (!isFullscreen.value) {
        return
    }
    chromeVisible.value = true
    if (chromeTimer !== null) {
        clearTimeout(chromeTimer)
    }
    chromeTimer = setTimeout(() => {
        chromeVisible.value = false
        chromeTimer = null
    }, chromeIdleMs)
}

/**
 * 清掉顶部栏的隐藏计时器。
 *
 * @returns 无
 */
function clearChromeTimer(): void {
    if (chromeTimer !== null) {
        clearTimeout(chromeTimer)
        chromeTimer = null
    }
}
/** 详情面板是否被指针悬停：悬停期间不自动收起。 */
const drawerHovered = ref(false)
/** 详情面板长时间无操作后自动收起的计时器。 */
let drawerTimer: ReturnType<typeof setTimeout> | null = null
/** 详情面板自动收起前的空闲时长。 */
const drawerIdleMs = 10_000

/**
 * 清掉详情面板的自动收起计时器。
 *
 * @returns 无
 */
function clearDrawerTimer(): void {
    if (drawerTimer !== null) {
        clearTimeout(drawerTimer)
        drawerTimer = null
    }
}

/**
 * 重新计时：详情面板打开期间，长时间没有操作就自动收起，避免一直盖住画面。
 *
 * @returns 无
 */
function scheduleDrawerHide(): void {
    clearDrawerTimer()
    if (drawer.value === null || drawerHovered.value || editorOpen.value) {
        return
    }
    drawerTimer = setTimeout(() => {
        drawerTimer = null
        if (!drawerHovered.value) {
            drawer.value = null
        }
    }, drawerIdleMs)
}

/**
 * 指针活动统一重置详情面板的空闲计时。
 *
 * @returns 无
 */
function onPointerActivity(): void {
    scheduleDrawerHide()
    showChrome()
}

/**
 * 指针进入详情面板：暂停自动收起，方便阅读统计。
 *
 * @returns 无
 */
function onDrawerEnter(): void {
    drawerHovered.value = true
    clearDrawerTimer()
}

/**
 * 指针离开详情面板：重新开始空闲计时。
 *
 * @returns 无
 */
function onDrawerLeave(): void {
    drawerHovered.value = false
    scheduleDrawerHide()
}

/**
 * 图片解码完成：记录自然尺寸并显示。
 *
 * @returns 无
 */
function onImageLoad(): void {
    imageLoaded.value = true
    const element = imageEl.value
    if (element) {
        mediaInfo.value = {
            width: naturalWidthOf(element),
            height: naturalHeightOf(element),
            durationMs: 0,
            previewUrl: null,
        }
    }
}

/**
 * 视频元数据就绪：记录分辨率与时长。
 *
 * @param info 播放器上报的元数据
 * @returns 无
 */
function onVideoMetadata(info: { width: number; height: number; durationMs: number }): void {
    mediaInfo.value = { ...mediaInfo.value, ...info }
}

/**
 * 视频封面帧就绪：详情面板用它做预览与「提取封面」。
 *
 * @param url 封面帧 data URL；取不到时为 null
 * @returns 无
 */
function onVideoFrame(url: string | null): void {
    mediaInfo.value = { ...mediaInfo.value, previewUrl: url }
}

/**
 * 提取当前画面为封面并另存：视频取抓到的帧，图片取原图。
 *
 * @returns 无
 */
async function extractCover(): Promise<void> {
    const item = media.value
    if (!item) {
        return
    }
    try {
        const source = mediaInfo.value.previewUrl ?? (isVideo.value ? null : item.url)
        if (!source) {
            showNotice(t('viewer.info.coverFailed', { reason: t('common.error') }))
            return
        }
        const response = await fetch(source)
        const blob = await response.blob()
        const extension =
            blob.type === 'image/jpeg' ? 'jpg' : blob.type === 'image/webp' ? 'webp' : 'png'
        const bytes = new Uint8Array(await blob.arrayBuffer())
        const base = item.name.replace(/\.[^.]+$/, '')
        const saved = await window.picturex.app.saveBytes({
            bytes,
            suggestedName: base + '-cover.' + extension,
        })
        if (saved) {
            showNotice(t('viewer.info.coverSaved', { path: saved.path.split(/[\\/]/).pop() ?? '' }))
        }
    } catch (caught) {
        showNotice(
            t('viewer.info.coverFailed', {
                reason: describeIpcError(caught, t('common.error')),
            }),
        )
    }
}

/**
 * 切换查看器全屏（图片与视频共用同一条路径）。
 *
 * @returns 无
 */
async function toggleViewerFullscreen(): Promise<void> {
    await toggleWindowFullscreen()
}

/**
 * 同步系统全屏状态；全屏切换会触发 resize，重查即可。
 *
 * @returns 无
 */
/** 已请求过关联的文件路径，避免同一文件反复提交。 */
const linkedPaths = new Set<string>()

/** 路径到关联资产身份的映射；有身份才有详情、标签与「另存到相册」。 */
const linkedByPath = ref<Record<string, { albumId: string; seq: number }>>({})

/** 当前媒体关联到的资产身份。 */
const linkedAsset = computed(() => {
    const path = media.value?.path ?? ''
    return linkedByPath.value[path] ?? null
})

/** 右侧抽屉当前展示的面板；插件键为任意字符串。 */
const drawer = ref<string | null>(null)

/**
 * 是否运行在独立查看器窗口里。
 *
 * 只有独占整个窗口的形态才能把工具条空白处当作窗口拖动区：在主窗口里打开的查看器
 * 若也带拖动区，鼠标按在按钮上会先被系统当成拖动窗口，表现为「能拖不能点」。
 */
const standalone = useStandaloneViewerWindow()

/** 工具条能力：按媒体类型、关联资产与窗口形态拼装。 */
const { taggerReady } = useModelStatus()
void ensureModelStatus()
const chromeCapabilities = computed<ViewerChromeCapability[]>(() => {
    const capabilities: ViewerChromeCapability[] = ['slideshow']
    const hasMedia = media.value !== null
    if (hasMedia && !isVideo.value) {
        capabilities.push('zoom')
    }
    if (!isVideo.value && playerEl.value?.supported === true) {
        capabilities.push('animate')
    }
    if (hasMedia) {
        capabilities.push('save', 'info', 'tags', 'fullscreen')
    }
    if (hasMedia && !isVideo.value) {
        capabilities.push('edit')
    }
    if (linkedAsset.value !== null && !isVideo.value && taggerReady.value) {
        capabilities.push('aiTag')
    }
    if (!standalone.value) {
        capabilities.push('close')
    }
    return capabilities
})

/** 当前关联资产是否已收藏；只用于按钮状态回显。 */
const favorite = ref(false)

/** AI 打标进行中。 */
const aiTagging = ref(false)

/** 右键菜单状态。 */
const contextMenu = ref<{ x: number; y: number } | null>(null)

/** 右键菜单条目；视频不提供复制图片。 */
const menuItems = computed<PxMenuItem[]>(() => {
    if (!media.value) {
        return []
    }
    const items: PxMenuItem[] = []
    if (!isVideo.value) {
        items.push({ key: 'copy', label: t('menu.copyImage') })
    }
    items.push({ key: 'saveAs', label: t('saveAs.title') })
    items.push({ key: 'info', label: t('viewer.info') })
    return items
})

/**
 * 打开右键菜单。
 *
 * @param event 鼠标事件
 * @returns 无
 */
function onContextMenu(event: MouseEvent): void {
    if (!media.value) {
        return
    }
    event.preventDefault()
    contextMenu.value = { x: event.clientX, y: event.clientY }
}

/**
 * 处理右键菜单选择。
 *
 * @param key 菜单项键
 * @returns 无
 */
function onMenuSelect(key: string): void {
    if (key === 'copy') {
        void copyImageToClipboard()
    } else if (key === 'saveAs') {
        openSaveAs()
    } else if (key === 'info') {
        drawer.value = 'info'
    }
}

/** 把当前图片复制到剪贴板。 */
async function copyImageToClipboard(): Promise<void> {
    const item = media.value
    if (!item) {
        return
    }
    try {
        await window.picturex.app.copyImage(item.url)
        showNotice(t('viewer.copied'))
    } catch (caught) {
        showNotice(t('viewer.copyFailed', { reason: describeIpcError(caught, t('common.error')) }))
    }
}

/** 一次性提示的展示时长。 */
const noticeDurationMs = 2400

/**
 * 显示一次性提示。
 *
 * @param text 文案
 * @returns 无
 */
function showNotice(text: string): void {
    notice.value = text
    if (noticeTimer !== null) {
        clearTimeout(noticeTimer)
    }
    noticeTimer = setTimeout(() => {
        notice.value = null
        noticeTimer = null
    }, noticeDurationMs)
}

/**
 * 换图：先解码再上屏。
 *
 * 旧图在解码期间保持可见，解码完成后一次性换 src，
 * 因此切换媒体不会出现白底占位，也不会在地址变化时重新解码同一张图。
 *
 * @param url 目标预览地址
 * @returns 无
 */
async function showImage(url: string | null): Promise<void> {
    const token = (loadToken += 1)
    if (url === null) {
        displayUrl.value = null
        imageLoaded.value = false
        return
    }
    if (url === displayUrl.value) {
        return
    }
    try {
        const loader = new Image()
        loader.src = url
        await loader.decode()
    } catch {
        // 解码失败也照样挂上，由浏览器给出错误占位，比一直空着更可诊断。
    }
    if (token !== loadToken) {
        return
    }
    displayUrl.value = url
}

/**
 * 用主进程状态覆盖本地媒体。
 *
 * @param state 媒体状态
 * @returns 无
 */
function applyState(state: ViewerMediaState): void {
    siblingCount.value = Math.max(1, state.siblingCount)
    siblingIndex.value = Math.max(0, state.siblingIndex)
    const incoming = state.media
    if (!incoming) {
        return
    }
    if (media.value?.path === incoming.path && media.value?.url === incoming.url) {
        return
    }
    media.value = incoming
}

/**
 * 主进程状态不可用时，用窗口参数构造兜底媒体。
 *
 * @returns 无
 */
function applyFallback(): void {
    if (props.file.path === '' || props.file.url === '') {
        return
    }
    const extension = props.file.name.split('.').at(-1)?.toLowerCase() ?? ''
    media.value = {
        path: props.file.path,
        url: props.file.url,
        name: props.file.name,
        kind: videoExtensions.has(extension) ? 'video' : 'image',
    }
}

/**
 * 在同目录兄弟列表里前后翻页。
 *
 * @param delta -1 上一张，1 下一张
 * @returns 无
 */
async function stepMedia(delta: -1 | 1): Promise<void> {
    // 拖入多文件时按投放顺序翻页；列表到头即停，不跨回目录兄弟。
    const dropped = droppedSiblings.value
    if (dropped.length > 1) {
        const next = droppedIndex.value + delta
        const target = dropped[next]
        if (target === undefined) {
            return
        }
        try {
            const state = await window.picturex.viewer.openPaths([target])
            if (state) {
                droppedIndex.value = next
                applyState(state)
            }
        } catch {
            // 投放文件已不可读时保持当前画面。
        }
        return
    }
    try {
        const state = await window.picturex.viewer.step(delta)
        if (state) {
            applyState(state)
        }
    } catch {
        // 主进程未就绪或窗口正在关闭时保持当前画面。
    }
}

/** 拉取当前窗口的媒体状态。 */
async function loadState(): Promise<void> {
    try {
        const state = await window.picturex.viewer.getState()
        if (state?.media) {
            applyState(state)
            return
        }
    } catch {
        // 主进程未就绪时继续走兜底，避免窗口空白。
    }
    applyFallback()
}

/** 等待关联的文件路径：引擎暂时不可用时靠它重试。 */
const pendingLinks = new Set<string>()

/** 每条路径已经尝试过的关联次数，用于退避。 */
const linkAttempts = new Map<string, number>()

/** 关联失败后的最大重试次数。 */
const maxLinkAttempts = 5

/** 重试定时器句柄。 */
let linkRetryTimer: ReturnType<typeof setTimeout> | null = null

/**
 * 把当前媒体关联进全局相册。
 *
 * 查看器打开的外部文件默认不属于任何相册；关联后它会出现在全局相册与全局图库里。
 * 引擎重启、刚启动或暂时不可用时接口会超时，这里保留等待队列并退避重试，
 * 引擎状态回到 ready 时立刻补一次，避免「打开过却永远没关联上」。
 *
 * @param item 当前媒体
 * @returns 无
 */
function linkMedia(item: ViewerMedia | null): void {
    const path = item?.path ?? ''
    if (path === '' || linkedPaths.has(path)) {
        return
    }
    linkedPaths.add(path)
    void attemptLink(path)
}

/**
 * 尝试关联一次；失败时按次数退避重试。
 *
 * @param path 文件绝对路径
 * @returns 无
 */
async function attemptLink(path: string): Promise<void> {
    try {
        const result = await linkExternalFile(path)
        pendingLinks.delete(path)
        linkAttempts.delete(path)
        linkedByPath.value = {
            ...linkedByPath.value,
            [path]: { albumId: result.albumId, seq: result.seq },
        }
    } catch (caught: unknown) {
        const attempts = (linkAttempts.get(path) ?? 0) + 1
        linkAttempts.set(path, attempts)
        if (attempts >= maxLinkAttempts) {
            linkedPaths.delete(path)
            linkAttempts.delete(path)
            pendingLinks.delete(path)
            showNotice(
                caught instanceof Error && caught.message ? caught.message : t('viewer.linkFailed'),
            )
            return
        }
        pendingLinks.add(path)
        scheduleLinkRetry()
    }
}

/**
 * 安排一次补关联：同一条等待队列共用一个定时器。
 *
 * @returns 无
 */
function scheduleLinkRetry(): void {
    if (linkRetryTimer !== null) {
        return
    }
    linkRetryTimer = setTimeout(() => {
        linkRetryTimer = null
        retryPendingLinks()
    }, 1500)
}

/**
 * 重试所有等待中的关联。
 *
 * @returns 无
 */
function retryPendingLinks(): void {
    if (pendingLinks.size === 0) {
        return
    }
    for (const path of [...pendingLinks]) {
        pendingLinks.delete(path)
        void attemptLink(path)
    }
}

/** 订阅句柄。 */
let unsubscribeMedia: (() => void) | undefined

/** 引擎状态订阅句柄。 */
let unsubscribeEngineState: (() => void) | undefined

/**
 * 对当前关联资产执行 AI 打标。
 *
 * 外部文件关联进全局图库后才有资产身份；没有身份时按钮保持禁用。
 *
 * @returns 无
 */
async function runAiTag(): Promise<void> {
    const linked = linkedAsset.value
    if (!linked || isVideo.value || aiTagging.value) {
        return
    }
    aiTagging.value = true
    try {
        const result = await tagAlbumAssets(linked.albumId, [linked.seq], 1)
        showNotice(t('viewer.aiTagged', { count: result.tagged }))
    } catch (caught) {
        showNotice(
            t('viewer.aiTagFailed', {
                reason: describeIpcError(caught, t('common.error')),
            }),
        )
    } finally {
        aiTagging.value = false
    }
}

/**
 * 切换收藏状态。
 *
 * @returns 无
 */
async function toggleFavorite(): Promise<void> {
    const linked = linkedAsset.value
    if (!linked) {
        return
    }
    try {
        const updated = await setAssetFavorite(linked.albumId, linked.seq, !favorite.value)
        favorite.value = updated.favorite
    } catch (caught) {
        showNotice(describeIpcError(caught, t('common.error')))
    }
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
 * 把关联资产移入回收站并关闭窗口。
 *
 * 只解除相册里的关联记录，磁盘上的原文件不会被删除。
 *
 * @returns 无
 */
async function removeLinked(): Promise<void> {
    const linked = linkedAsset.value
    const path = media.value?.path ?? ''
    if (!linked || path === '') {
        return
    }
    try {
        await removeAsset(linked.albumId, linked.seq)
        const next = { ...linkedByPath.value }
        delete next[path]
        linkedByPath.value = next
        emit('close')
    } catch (caught) {
        showNotice(describeIpcError(caught, t('common.error')))
    }
}

/**
 * 切换抽屉面板；再次点同一个按钮即收起。
 *
 * @param panel 目标面板
 * @returns 无
 */
function toggleDrawer(panel: string): void {
    drawer.value = drawer.value === panel ? null : panel
}

/** 打开编辑器；视频不响应。 */
function openEditor(): void {
    if (!media.value || isVideo.value || media.value.url === '') {
        return
    }
    editedBlob.value = null
    editorSuspended.value = false
    editorOpen.value = true
}

/**
 * 收起编辑器并进入另存为。
 *
 * @param payload 编辑器导出的图片
 * @returns 无
 */
function onEditorExport(payload: {
    blob: Blob
    width: number
    height: number
    format: 'png' | 'jpeg' | 'webp' | 'gif'
}): void {
    editedBlob.value = payload.blob
    editedExtension.value = payload.format === 'jpeg' ? 'jpg' : payload.format
    editedSize.value = { width: payload.width, height: payload.height }
    editorOpen.value = false
    editorSuspended.value = false
    saveAsOpen.value = true
}

/** 收起编辑器，同时清掉临时查看状态。 */
function closeEditor(): void {
    editorOpen.value = false
    editorSuspended.value = false
}

/** 在编辑与查看模式之间切换；编辑状态全部保留。 */
function toggleEditorSuspended(): void {
    if (!editorOpen.value) {
        return
    }
    editorSuspended.value = !editorSuspended.value
}

/** 打开另存为。 */
function openSaveAs(): void {
    if (!media.value) {
        return
    }
    editedBlob.value = null
    saveAsOpen.value = true
}

/** 关闭另存为并清掉编辑结果。 */
function closeSaveAs(): void {
    saveAsOpen.value = false
    editedBlob.value = null
}

/**
 * 另存当前（或编辑后的）图片到用户选择的位置。
 *
 * @returns 无
 */
async function saveToPath(): Promise<void> {
    const item = media.value
    if (!item || savingEdit.value) {
        return
    }
    savingEdit.value = true
    try {
        const blob = editedBlob.value
        if (blob) {
            const bytes = new Uint8Array(await blob.arrayBuffer())
            const base = item.name.replace(/\.[^.]+$/, '')
            const saved = await window.picturex.app.saveBytes({
                bytes,
                suggestedName: `${base}-edited.${editedExtension.value}`,
            })
            if (saved) {
                showNotice(t('saveAs.done', { path: saved.path.split(/[\\/]/).pop() ?? '' }))
            }
        } else {
            const saved = await window.picturex.app.saveMediaAs({
                sourceUrl: item.url,
                suggestedName: item.name,
            })
            if (saved) {
                showNotice(t('saveAs.done', { path: saved.path.split(/[\\/]/).pop() ?? '' }))
            }
        }
        closeSaveAs()
    } catch (caught) {
        showNotice(describeIpcError(caught, t('common.error')))
    } finally {
        savingEdit.value = false
    }
}

/**
 * 把当前图片存入另一个相册；有编辑结果时存入编辑后的版本。
 *
 * @param targetAlbumId 目标相册 ID
 * @param targetName 目标相册名称
 * @returns 无
 */
async function saveToAlbum(targetAlbumId: string, targetName: string): Promise<void> {
    const linked = linkedAsset.value
    if (!linked || savingEdit.value) {
        return
    }
    savingEdit.value = true
    try {
        const dataUrl = editedBlob.value
            ? await new Promise<string>((resolve, reject) => {
                  const reader = new FileReader()
                  reader.onerror = () => reject(new Error(t('common.error')))
                  reader.onload = () => {
                      resolve(typeof reader.result === 'string' ? reader.result : '')
                  }
                  reader.readAsDataURL(editedBlob.value as Blob)
              })
            : undefined
        await copyAssetToAlbum(linked.albumId, linked.seq, targetAlbumId, dataUrl)
        showNotice(t('saveAs.albumDone', { name: targetName }))
        closeSaveAs()
    } catch (caught) {
        showNotice(describeIpcError(caught, t('common.error')))
    } finally {
        savingEdit.value = false
    }
}

/**
 * 处理拖拽投放：主进程用第一个文件替换当前媒体。
 *
 * @param paths 拖拽得到的真实路径
 * @returns 无
 */
async function onDropped(paths: string[]): Promise<void> {
    const first = paths[0]
    if (first === undefined) {
        return
    }
    // 多文件投放：先建立投放顺序的兄弟列表并跳到第一个；单文件投放清空列表，
    // 回到主进程按目录维护的兄弟列表。
    if (paths.length > 1) {
        droppedSiblings.value = [...paths]
        droppedIndex.value = 0
    } else {
        droppedSiblings.value = []
        droppedIndex.value = 0
    }
    try {
        const state = await window.picturex.viewer.openPaths([first])
        if (state) {
            applyState(state)
        }
    } catch {
        // 投放失败时保持当前媒体，不弹出额外提示。
    }
}

/**
 * 键盘快捷键：Esc 逐层关闭，R 旋转，F 全屏，Shift+F 收藏，Delete 移入回收站。
 *
 * 工具条只保留统一的那组动作，这几个动作在独立窗口里改为快捷键触发；
 * 输入框获得焦点时不拦截，避免把字母打进缩放框。
 *
 * @param event 键盘事件
 * @returns 无
 */
function onKeydown(event: KeyboardEvent): void {
    scheduleDrawerHide()
    // 编辑模式下的按键（Esc 退出、Tab 切换、撤销与保存）由编辑器自己处理。
    if (editing.value) {
        return
    }
    const target = event.target
    const typing =
        target instanceof HTMLElement && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)
    // 问号打开键位帮助；输入框里不拦截，避免把问号打进缩放框。
    if (!typing && event.key === '?') {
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
    if (event.key === 'Escape') {
        if (drawer.value !== null) {
            drawer.value = null
            return
        }
        emit('close')
        return
    }
    if (typing) {
        return
    }
    // 视频就绪后由播放器接管空格、方向键、M、F 与逐帧键。
    if (isVideo.value && videoPlayer.value?.handleKey(event) === true) {
        event.preventDefault()
        return
    }
    // 翻页与缩放走用户键位表，和相册、插件查看器保持同一含义。
    const overrides = keybindings.value.overrides
    if (viewerActionMatches(event, 'viewer.prev', overrides)) {
        event.preventDefault()
        void stepMedia(-1)
        return
    }
    if (viewerActionMatches(event, 'viewer.next', overrides)) {
        event.preventDefault()
        void stepMedia(1)
        return
    }
    if (viewerActionMatches(event, 'viewer.zoomIn', overrides)) {
        event.preventDefault()
        zoomBy(VIEWER_ZOOM_FACTOR)
        return
    }
    if (viewerActionMatches(event, 'viewer.zoomOut', overrides)) {
        event.preventDefault()
        zoomBy(1 / VIEWER_ZOOM_FACTOR)
        return
    }
    if (viewerActionMatches(event, 'viewer.zoomReset', overrides)) {
        event.preventDefault()
        resetView()
        return
    }
    if (event.key === 'r' || event.key === 'R') {
        rotate()
        return
    }
    if (event.key === 'f' || event.key === 'F') {
        // F 与视频播放器保持一致切全屏；收藏退到 Shift+F。
        if (event.shiftKey) {
            void toggleFavorite()
        } else {
            void toggleViewerFullscreen()
        }
        return
    }
    if (event.key === 'Delete') {
        void removeLinked()
    }
}

// 换媒体：清缩放/平移/旋转与收藏回显，再解码新图。
watch(drawer, (value) => {
    if (value === null) {
        clearDrawerTimer()
        return
    }
    scheduleDrawerHide()
})

watch(
    () => media.value?.path,
    () => {
        resetTransform()
        favorite.value = false
        linkMedia(media.value)
        if (standalone.value && media.value) {
            document.title = media.value.name
        }
        void showImage(isVideo.value ? null : (media.value?.url ?? null))
    },
    { immediate: true },
)

watch([scale, rotation, imageEl], () => {
    syncTransform()
})

onMounted(() => {
    unsubscribeEngineState = window.picturex.engine.onState((state) => {
        if (state === 'ready') {
            retryPendingLinks()
        }
    })
    // 独立窗口：把宿主页面的 #app 摘出布局。
    // -webkit-app-region: drag 只对正常文档流里的元素生效，固定定位的浮层不会被当成可拖区；
    // 因此查看器必须回到文档流，而 #app 占满一屏会把查看器顶到视口下方，必须先让它退出布局。
    if (standalone.value) {
        document.documentElement.dataset['standaloneViewer'] = 'true'
    }
    unsubscribeMedia = window.picturex.viewer.onMediaChanged(applyState)
    void loadState()
    void syncFullscreen()
    // 独立窗口的标题跟随当前文件名，任务栏与 Alt+Tab 里能一眼认出。
    if (standalone.value && media.value) {
        document.title = media.value.name
    }
    window.addEventListener('keydown', onKeydown)
    window.addEventListener('resize', syncFullscreen)
    window.addEventListener('pointermove', onPointerActivity)
})

onBeforeUnmount(() => {
    stopSlideshow()
    delete document.documentElement.dataset['standaloneViewer']
    unsubscribeEngineState?.()
    if (linkRetryTimer !== null) {
        clearTimeout(linkRetryTimer)
        linkRetryTimer = null
    }
    unsubscribeMedia?.()
    unsubscribeMedia = undefined
    window.removeEventListener('keydown', onKeydown)
    window.removeEventListener('resize', syncFullscreen)
    window.removeEventListener('pointermove', onPointerActivity)
    clearDrawerTimer()
    clearChromeTimer()
    disposeSurface()
    if (noticeTimer !== null) {
        clearTimeout(noticeTimer)
        noticeTimer = null
    }
})
</script>

<template>
    <ViewerShell
        :label="media?.name ?? t('viewer.dialogLabel')"
        :root-class="[
            'file-viewer',
            {
                'file-viewer--fullscreen': isFullscreen,
                'file-viewer--standalone': standalone,
            },
        ]"
        :close-on-esc="drawer === null && contextMenu === null && !helpOpen && !editing"
        :trap-focus="!editing"
        @close="emit('close')"
        @contextmenu="onContextMenu"
    >
        <template #backdrop>
            <!-- 背景：当前画面的模糊铺底 + 查看器暗角；独立窗口与内嵌浮层共用同一套材质。 -->
            <div class="file-viewer__backdrop" :style="backdropStyle" aria-hidden="true" />
            <div class="file-viewer__veil" aria-hidden="true" />
        </template>

        <p v-if="notice" class="file-viewer__notice" role="status">{{ notice }}</p>

        <PxContextMenu
            :open="contextMenu !== null"
            :x="contextMenu?.x ?? 0"
            :y="contextMenu?.y ?? 0"
            :items="menuItems"
            @select="onMenuSelect"
            @close="contextMenu = null"
        />

        <div
            ref="stageEl"
            class="file-viewer__stage"
            :class="{ 'file-viewer__stage--zoomed': scale > 1 }"
            @wheel.prevent="onWheel"
            @dblclick="onDoubleClick"
            @pointerdown="onPointerDown"
        >
            <VideoPlayer
                v-if="isVideo && media"
                ref="videoPlayer"
                :key="media.path"
                class="file-viewer__video"
                album-id=""
                :seq="0"
                :direct-url="media.url"
                :title="media.name"
                :safe-area="standalone && !isFullscreen"
                :edge-controls="standalone"
                :immersive="isFullscreen"
                @metadata="onVideoMetadata"
                @frame="onVideoFrame"
                @stats="onVideoStats"
            />
            <AnimatedImagePlayer
                v-else-if="displayUrl"
                ref="playerEl"
                class="file-viewer__media"
                :class="{
                    'file-viewer__media--loaded': imageLoaded,
                    'file-viewer__media--dragging': dragging,
                }"
                :src="displayUrl"
                :filename="media?.name ?? null"
                :label="media?.name ?? ''"
                @load="onImageLoad"
            />
            <div v-else class="file-viewer__empty">
                <PxIcon name="picture" :size="24" />
                <span>{{ t('viewer.noMedia') }}</span>
            </div>
            <!-- 编辑层贴在图片原来的位置上：与主查看器共用同一个编辑器。 -->
            <Transition name="file-viewer-editor">
                <ViewerEditor
                    v-if="editorOpen && media && !isVideo"
                    :open="editorOpen"
                    :src="media.url"
                    :frame="editorFrame"
                    :filename="media.name"
                    :initial-rotation="editorRotation"
                    :suspended="editorSuspended"
                    @close="closeEditor"
                    @toggle-view="toggleEditorSuspended"
                    @export="onEditorExport"
                />
            </Transition>
        </div>

        <header
            class="file-viewer__topbar"
            :class="{
                'file-viewer__topbar--drag': standalone,
                'file-viewer__topbar--hidden': editing,
                'file-viewer__topbar--idle': isFullscreen && !chromeVisible,
            }"
        >
            <span class="file-viewer__name" :title="media?.name ?? ''">
                <span class="file-viewer__name-text">
                    {{ media?.name ?? t('viewer.noMedia') }}
                </span>
                <button
                    v-for="panel in matchedPanels"
                    :key="panel.key"
                    type="button"
                    class="file-viewer__panel"
                    :title="t(panel.labelKey)"
                    @click="toggleDrawer(panel.key)"
                >
                    {{ t(panel.labelKey) }}
                </button>
            </span>

            <div class="file-viewer__chrome">
                <ViewerChrome
                    inline
                    :zoom="Math.round(scale * 100)"
                    :fit-mode="fitMode"
                    :capabilities="chromeCapabilities"
                    :zoom-locked="zoomLocked"
                    :slideshow="slideshow"
                    :animation-playing="playerEl?.playing ?? true"
                    :animation-speed="playerEl?.speed ?? 1"
                    :position="siblingLabel"
                    :hint="media?.name ?? null"
                    :ai-tagging="aiTagging"
                    :info-active="drawer === 'info'"
                    :tags-active="drawer === 'tags'"
                    :window-drag="standalone"
                    :window-controls="false"
                    :title="media?.name ?? null"
                    :hidden="editing"
                    meta-hidden
                    @zoom-in="zoomBy(VIEWER_ZOOM_FACTOR)"
                    @zoom-out="zoomBy(1 / VIEWER_ZOOM_FACTOR)"
                    @zoom-fit="resetView"
                    @zoom-change="onZoomPercent"
                    @fit-mode="setFitMode"
                    @toggle-zoom-lock="toggleZoomLock"
                    @toggle-slideshow="toggleSlideshow"
                    @toggle-animation="toggleAnimation"
                    @cycle-animation-speed="cycleAnimationSpeed"
                    @help="helpOpen = true"
                    @edit="openEditor"
                    @save="openSaveAs"
                    @info="toggleDrawer('info')"
                    @tags="toggleDrawer('tags')"
                    @ai-tag="runAiTag"
                    @fullscreen="toggleViewerFullscreen"
                    @close="emit('close')"
                />
            </div>

            <ViewerWindowControls
                v-if="standalone && !isFullscreen"
                class="file-viewer__controls"
            />
        </header>

        <Transition name="file-viewer-drawer">
            <aside
                v-if="drawer && media"
                class="file-viewer__drawer"
                @pointerenter="onDrawerEnter"
                @pointerleave="onDrawerLeave"
            >
                <!-- 已关联图库：详情与标签都走图库那套面板。 -->
                <template v-if="linkedAsset">
                    <ViewerInfoPanel
                        v-if="drawer === 'info'"
                        :album-id="linkedAsset.albumId"
                        :seq="linkedAsset.seq"
                        :thumb-url="media?.url ?? null"
                        :filename="media?.name ?? ''"
                        :kind="media?.kind"
                        @close="drawer = null"
                    />
                    <component
                        :is="activePanel.component"
                        v-else-if="activePanel"
                        :album-id="linkedAsset.albumId"
                        :seq="linkedAsset.seq"
                        :open="true"
                        @navigate-author="emit('close')"
                    />
                    <ViewerTagPanel v-else :album-id="linkedAsset.albumId" :seq="linkedAsset.seq" />
                </template>
                <!-- 未关联：展示文件本身的详情，并说明标签需要先入库。 -->
                <MediaFileInfoPanel
                    v-else
                    :media="media"
                    :width="mediaInfo.width"
                    :height="mediaInfo.height"
                    :duration-ms="mediaInfo.durationMs"
                    :preview-url="mediaInfo.previewUrl"
                    :stats="isVideo ? videoStats : null"
                    :linked="false"
                    :focus="drawer === 'tags' ? 'tags' : 'info'"
                    @close="drawer = null"
                    @extract-cover="extractCover"
                />
            </aside>
        </Transition>

        <ViewerDropLayer mode="viewer" @dropped="onDropped" />

        <SaveAsDialog
            :open="saveAsOpen"
            :allow-overwrite="false"
            :allow-album="linkedAsset !== null"
            :filename="media?.name ?? ''"
            :busy="savingEdit"
            @close="closeSaveAs"
            @save-path="saveToPath"
            @save-album="saveToAlbum"
        />

        <ViewerHelp :open="helpOpen" :overrides="keybindings.overrides" @close="helpOpen = false" />
    </ViewerShell>
</template>

<style scoped>
:global(.file-viewer) {
    position: fixed;
    inset: 0;
    z-index: var(--px-z-overlay);
    display: flex;
    flex-direction: column;
    overflow: hidden;
    /* 与主窗口一致：页面只铺一层薄薄的暗角，系统材质（亚克力 / vibrancy）透出来。 */
    background: var(--px-color-media-veil-flat);
    color: var(--px-color-text-on-accent);
}

/*
 * 独立窗口：查看器必须回到正常文档流。
 *
 * -webkit-app-region: drag 只对文档流里的元素生效：固定定位 + z-index 的浮层
 * 不会被窗口当作可拖区，按下鼠标什么也不会发生。因此这里改用相对定位铺满窗口，
 * 并让宿主页面的 #app 退出布局（见脚本里的 data-standalone-viewer 标记）——
 * 否则 #app 占满一屏会把整块查看器顶到视口下方，表现就是「有声音没画面」。
 */
:global(.file-viewer--standalone) {
    position: relative;
    inset: auto;
    z-index: auto;
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: var(--px-color-media-veil-strong);
}

/* 独立窗口的宿主页面只承载查看器：#app 不参与布局，查看器从视口左上角铺满。 */
:global(html[data-standalone-viewer='true'] #app) {
    display: none;
}

/*
 * 背景层：把当前画面放大、模糊、压低对比后铺满窗口。
 * 没有可用画面（例如视频还没有封面）时退化成主题色的两团柔光。
 */
.file-viewer__backdrop {
    position: absolute;
    z-index: 0;
    inset: -64px;
    /* 不铺不透明底色：让系统材质从模糊画面后面透出来。 */
    background-color: transparent;
    background-image:
        radial-gradient(
            60% 70% at 18% 18%,
            color-mix(in srgb, var(--px-color-brand) 20%, transparent),
            transparent 70%
        ),
        radial-gradient(
            70% 80% at 82% 78%,
            color-mix(in srgb, var(--px-color-media-ink-1) 12%, transparent),
            transparent 72%
        );
    background-position: center;
    background-size: cover;
    filter: blur(var(--px-media-blur-veil)) saturate(var(--px-media-saturate));
    opacity: 0.32;
    pointer-events: none;
    transform: scale(1.08);
}

/* 暗角：顶部与底部压暗，保证工具栏和控件条上的文字始终可读。 */
.file-viewer__veil {
    position: absolute;
    z-index: 0;
    inset: 0;
    background:
        linear-gradient(
            180deg,
            var(--px-color-media-scrim-top),
            transparent 14%,
            transparent 76%,
            var(--px-color-media-scrim-bottom)
        ),
        var(--px-color-media-veil-flat);
    pointer-events: none;
}

/* 性能模式关掉模糊铺底，只保留深色底。 */
html[data-visuals='performance'] .file-viewer__backdrop {
    display: none;
}

:global(html[data-visuals='performance'] .file-viewer) {
    background: var(--px-color-media-veil-strong);
}

/*
 * 顶部栏：独立窗口的窗口拖动区与工具栏。整条 48px 在无边框窗口里都是拖动区，
 * 文件名、工具栏空白同样可拖；按钮、输入框与窗口三键各自 no-drag。
 */
/*
 * 顶栏脱离布局悬浮在画面之上：画面可以从它后面铺满整个窗口，
 * 顶栏自带一层顶部暗角保证文件名与按钮的可读性。
 */
.file-viewer__topbar {
    position: relative;
    z-index: 3;
    display: grid;
    height: calc(var(--px-space-40) + var(--px-space-16));
    align-items: center;
    gap: var(--px-space-8);
    grid-template-columns: minmax(0, 1fr) auto minmax(min-content, 1fr);
    padding: 0 var(--px-space-16);
    background: linear-gradient(180deg, var(--px-color-media-scrim-top), transparent);
    transition: opacity var(--px-motion-base) var(--px-ease-standard);
}

/*
 * 窗口拖动区：唯一实现是 -webkit-app-region: drag，没有任何 JS 搬窗口的兜底。
 *
 * 这条规则要求顶栏是顶栏那一带里最后绘制的内容，并且自身不带
 * transform / filter / will-change / backdrop-filter：这些属性会把元素提升成
 * 独立合成层，可拖区就上报不到窗口。播放器侧也遵守同一条约束，
 * 因此图片与视频的窗口拖动表现完全一致。
 *
 * 顶栏永远不会 pointer-events: none —— 可拖区计算会跳过这类元素。
 */
.file-viewer__topbar--drag {
    -webkit-app-region: drag;
}

/*
 * 独立窗口的顶栏改成固定定位、高 z-index，并排在画面层之后绘制。
 *
 * 实测：可拖区只有在「最后绘制、且在画面层之上」时才会被窗口接收
 * （否则 WM_NCHITTEST 一律返回 HTCLIENT，按下鼠标没有任何反应）。
 * 顶栏因此放到 stage 之后，并固定在最上层；工具栏与窗口三键是它的子元素，
 * 各自 no-drag，所以空白处拖窗口、按钮照常点击。
 */
.file-viewer--standalone .file-viewer__topbar {
    position: fixed;
    z-index: var(--px-z-sticky);
    top: 0;
    right: 0;
    left: 0;
}

.file-viewer__topbar--hidden {
    opacity: 0;
    pointer-events: none;
}

/* 全屏空闲：顶栏淡出，画面与右上角窗口三键保留。 */
.file-viewer__topbar--idle {
    opacity: 0;
    pointer-events: none;
}

/* 文件名：顶部栏最左侧纯文字，不带胶囊底色；长文件名截断而不是压到工具栏上。 */
.file-viewer__name {
    position: relative;
    z-index: var(--px-z-sticky-raised);
    display: inline-flex;
    min-width: 0;
    max-width: min(240px, 38vw);
    align-items: center;
    gap: var(--px-space-8);
    grid-column: 1;
    padding: 0;
    border: 0;
    background: transparent;
    color: var(--px-color-text-on-accent);
    font-size: var(--px-font-size-12);
    text-shadow: var(--px-shadow-text-on-media);
}

.file-viewer__topbar--drag .file-viewer__name {
    -webkit-app-region: drag;
}

.file-viewer__name-text {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

/* 小屏幕不显示文件名：顶栏列是显式定位的，隐藏后工具栏与窗口三键位置不变。 */
@media (max-width: 599px) {
    .file-viewer__name {
        display: none;
    }
}

/* 工具栏独占中列：文件名隐藏或变窄时也不会把窗口三键挤到中间。 */
.file-viewer__chrome {
    display: flex;
    min-width: 0;
    align-items: center;
    grid-column: 2;
    justify-content: center;
    -webkit-app-region: no-drag;
}

/* 窗口三键固定在顶栏第三列；抬到拖动带之上才点得到。 */
.file-viewer__controls {
    position: relative;
    z-index: var(--px-z-sticky-raised);
    grid-column: 3;
    justify-self: end;
    -webkit-app-region: no-drag;
}

.file-viewer__panel {
    flex: 0 0 auto;
    padding: 0 var(--px-space-4);
    border: 0;
    border-radius: var(--px-radius-4);
    background: var(--px-color-brand);
    color: var(--px-color-text-on-accent);
    cursor: pointer;
    font-family: inherit;
    font-size: var(--px-font-size-12);
    letter-spacing: var(--px-tracking-wide);
    line-height: 14px;
    -webkit-app-region: no-drag;
}

.file-viewer__panel:hover {
    filter: brightness(1.08);
}

.file-viewer__notice {
    position: absolute;
    z-index: 6;
    top: calc(var(--px-space-40) + var(--px-space-12));
    left: 50%;
    margin: 0;
    padding: var(--px-space-4) var(--px-space-12);
    border-radius: var(--px-radius-8);
    background: var(--px-color-media-panel-soft);
    color: var(--px-color-text-on-accent);
    font-size: var(--px-font-size-12);
    white-space: nowrap;
    backdrop-filter: blur(var(--px-media-blur-base));
    transform: translateX(-50%);
}

/*
 * 舞台铺满整个窗口：图片与视频都可以落在工具栏后面，
 * 工具栏、控件条与抽屉都是浮在它上面的独立层。
 */
.file-viewer__stage {
    position: absolute;
    z-index: 0;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 0;
    overflow: hidden;
    touch-action: none;
}

/* 全屏时顶栏已经绝对定位，这里只补自动隐藏与安全区。 */
.file-viewer--fullscreen .file-viewer__stage {
    padding: 0;
}

/* 视频播放器铺满舞台：控件条才能按舞台宽度排版，而不是被视频默认 300px 撑开。 */
.file-viewer__video {
    width: 100%;
    height: 100%;
}

/*
 * 独立窗口：舞台让出顶栏那一带，媒体盒永不与窗口拖动区重叠。
 *
 * 这是 -webkit-app-region: drag 的结构保证：即使视频表面被系统提升成叠加层、
 * 直接压在普通内容之上，它也不可能盖住顶栏的拖动区。图片与视频共用同一条规则，
 * 因此任何宽高比、任何媒体类型下窗口都能拖。
 */
/*
 * 安全区：上下各留出与顶栏同高的一条带。
 *
 * 图片直接缩媒体盒即可；视频必须缩「画面层」而不是媒体盒——
 * 画面层是视频所在的合成层，只要它的外框盖到顶栏那一带，
 * 顶栏的 -webkit-app-region: drag 就可能被这层挤掉。控件条是画面层的兄弟，
 * 仍然贴着窗口下沿。
 */
.file-viewer--standalone:not(.file-viewer--fullscreen) .file-viewer__media {
    max-height: calc(100% - 2 * (var(--px-space-40) + var(--px-space-16)));
}

/*
 * 视频与图片共用同一个媒体盒：视频不再是铺满整窗的合成表面，
 * 尺寸、圆角与投影都由播放器自身的媒体元素按图片那套规则决定。
 */

/*
 * 全屏：画面铺满窗口，顶部工具栏改为悬浮层，指针活动时出现、静止 2.5 秒后淡出。
 */
.file-viewer--fullscreen .file-viewer__topbar {
    position: absolute;
    z-index: 6;
    top: 0;
    right: 0;
    left: 0;
}

.file-viewer--fullscreen .file-viewer__stage {
    padding: 0;
}

.file-viewer--fullscreen .file-viewer__media {
    border-radius: 0;
    box-shadow: none;
}

/* 画面铺满可用区域：小窗口里等于贴边，大屏全屏时也不会停在原始像素尺寸。 */
.file-viewer--fullscreen .file-viewer__media {
    width: 100%;
    height: 100%;
    object-fit: contain;
}

.file-viewer__stage--zoomed {
    cursor: grab;
}

.file-viewer__stage--zoomed:active {
    cursor: grabbing;
}

.file-viewer__media {
    max-width: 100%;
    max-height: 100%;
    width: auto;
    height: auto;
    border-radius: var(--px-radius-12);
    box-shadow: var(--px-color-media-shadow-3);
    object-fit: contain;
    opacity: 0;
    transform-origin: center;
    transition:
        transform var(--px-motion-fast) var(--px-ease-standard),
        opacity var(--px-motion-base) var(--px-ease-standard);
    will-change: transform;
}

.file-viewer__media--loaded {
    opacity: 1;
}

/* 拖动中不做过渡，避免画面追赶指针。 */
.file-viewer__media--dragging {
    transition: none;
}

.file-viewer__empty {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: var(--px-space-8);
    color: var(--px-color-media-ink-2);
    font-size: var(--px-font-size-14);
}

/* 抽屉沿用相册查看器同一几何：右缘内缩、360 上限、20 圆角。 */
.file-viewer__drawer {
    position: absolute;
    z-index: 5;
    top: calc(var(--px-space-40) + var(--px-space-16));
    right: var(--px-space-16);
    bottom: var(--px-space-16);
    display: flex;
    width: min(360px, calc(100% - var(--px-space-32)));
    overflow: hidden;
    border-radius: var(--px-radius-20);
    background: var(--px-color-media-glass-outer);
    color: var(--px-color-text-on-accent);
    backdrop-filter: blur(var(--px-media-blur-thick)) saturate(var(--px-media-saturate));
    box-shadow: var(--px-color-media-shadow-3);
    -webkit-app-region: no-drag;
}

/* 性能模式没有背景模糊，改用高不透明度底色保证文字对比度。 */
html[data-visuals='performance'] .file-viewer__drawer {
    background: var(--px-color-media-veil-strong);
}

.file-viewer-drawer-enter-active,
.file-viewer-drawer-leave-active {
    transition:
        opacity 160ms var(--px-ease-standard),
        transform 200ms var(--px-ease-emphasized);
}

.file-viewer-drawer-enter-from,
.file-viewer-drawer-leave-to {
    opacity: 0;
    transform: translateX(16px) scale(0.98);
}

/* 减少动效偏好下抽屉与图片都不做过渡。 */
@media (prefers-reduced-motion: reduce) {
    .file-viewer-drawer-enter-active,
    .file-viewer-drawer-leave-active {
        transition: none;
    }

    .file-viewer-drawer-enter-from,
    .file-viewer-drawer-leave-to {
        transform: none;
    }

    .file-viewer__media {
        transition: none;
    }
}

@media (max-width: 599px) {
    .file-viewer__stage {
        padding: calc(var(--px-space-40) + var(--px-space-16)) var(--px-space-8)
            calc(var(--px-space-40) + var(--px-space-8));
    }

    .file-viewer__drawer {
        top: calc(var(--px-space-40) + var(--px-space-16));
        right: var(--px-space-8);
        bottom: var(--px-space-8);
        left: var(--px-space-8);
        width: auto;
    }
}
</style>
