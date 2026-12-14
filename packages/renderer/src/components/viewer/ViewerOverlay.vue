<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, toRef, watch } from 'vue'
import { buildPath, getAssetThumbnailRoute } from '@picturex/contracts'
import type { AssetSummary } from '@picturex/contracts'
import { tagAlbumAssets } from '../../lib/api/ai'
import { warmThumbnails } from '../../lib/engine'
import { t } from '../../lib/i18n'
import { usePreferences } from '../../lib/preferences'
import { matchedViewerPanels } from '../../lib/plugin-registry'
import { pickThumbUrl, useDevicePixelRatio } from '../../lib/thumbnail-lod'
import { clampKeybindingStepPx } from '../../lib/keybinding-step'
import { nextHotzonePan } from '../../lib/hotzone-step'
import { viewerPanLimit, VIEWER_ZOOM_FACTOR } from '../../lib/viewer-zoom'
import { useViewerSurface } from '../../lib/viewer/surface'
import { useWindowFullscreen } from '../../lib/viewer/fullscreen'
import { useViewerCompare } from '../../lib/viewer/use-viewer-compare'
import { useViewerPanels } from '../../lib/viewer/use-viewer-panels'
import { useViewerKeyboard } from '../../lib/viewer/use-viewer-keyboard'
import { useViewerSlideshow } from '../../lib/viewer/use-viewer-slideshow'
import { useViewerEdit } from '../../lib/viewer/use-viewer-edit'
import { useViewerPixelProbe } from '../../lib/viewer/use-pixel-probe'
import { naturalWidthOf } from '../../lib/viewer/media-size'
import { PxDialog, PxInput } from '@xeonsky/app-ui'
import PxContextMenu from '../PxContextMenu.vue'
import ViewerInfoPanel from '../ViewerInfoPanel.vue'
import ViewerTagPanel from '../ViewerTagPanel.vue'
import SimilarPanel from '../viewer/SimilarPanel.vue'
import ViewerChrome from '../viewer/ViewerChrome.vue'
import type { ViewerChromeCapability } from '../viewer/viewer-capabilities'
import ViewerFilmstrip from './ViewerFilmstrip.vue'
import ViewerHelp from './ViewerHelp.vue'
import ViewerShell from './ViewerShell.vue'
import AnimatedImagePlayer from './AnimatedImagePlayer.vue'
import HotzoneOverlay from '../viewer/HotzoneOverlay.vue'
import ViewerEditor from '../viewer/ViewerEditor.vue'
import SaveAsDialog from '../viewer/SaveAsDialog.vue'
import SaveConfirmDialog from '../viewer/SaveConfirmDialog.vue'
import EditExitDialog from '../viewer/EditExitDialog.vue'
import VideoPlayer from '../VideoPlayer.vue'
import ViewerWindowControls from '../ViewerWindowControls.vue'
import { getAssetInfo } from '../../lib/api/assets'
import { useEditorFrame } from '../../lib/use-editor-frame'
import { createRequest, requestData } from '../../lib/api/core'
import { describeIpcError } from '../../lib/ipc-error'
import { ensureModelStatus, useModelStatus } from '../../lib/model-status'

/** Component props. */
const props = defineProps<{
    /** Asset list. */
    items: AssetSummary[]
    /** Current index. */
    index: number
    /** 所属相册 ID；作为插件扩展页的上下文 */
    albumId?: string
    /** 回收站模式：只提供查看与恢复，编辑/保存/详情等入口全部停用 */
    trash?: boolean
}>()

const emit = defineEmits<{
    'update:index': [index: number]
    'edit-tags': [seq: number]
    favorite: [asset: AssetSummary]
    remove: [asset: AssetSummary]
    'tags-changed': []
    /** 从回收站恢复当前资产 */
    restore: [asset: AssetSummary]
    close: []
    /** 翻到已加载列表末尾：请求宿主续页 */
    'request-more': []
}>()

/** 分P 跳转取预览图时使用的缩略图档位：够看清整页，又不必取回原图。 */
const PINNED_THUMB_SIZE = 1024

/** 缩放范围 5% ~ 2000%，滚轮与按钮共用乘法步进（边界在 lib/viewer-zoom）。 */
const ZOOM_FACTOR = VIEWER_ZOOM_FACTOR

/** 剪贴板状态提示的展示时长。 */
const noticeDurationMs = 2200

/** WSAD 热区叠加层在最后一次移动后继续显示的时间。 */
const hotzoneFlashMs = 420

const api = window.picturex

/** 渲染层共享偏好：初始缩放与键位（含 WSAD 热区）都由设置页控制。 */
const { viewerDefaultZoom, keybindings } = usePreferences()

/**
 * 相似结果里不在宿主列表窗口内的资产。
 *
 * 查看器的翻页与上下一张都基于宿主传入的 items，而相似检索可能命中尚未
 * 加载或已被筛选掉的资产；这类资产换算不出 items 下标，单独记一份展示用
 * 覆盖项，避免点选结果后毫无反应。切换列表位置时立即放弃覆盖。
 */
const pinnedAsset = ref<AssetSummary | null>(null)

const current = computed(() => pinnedAsset.value ?? props.items[props.index] ?? null)
/** 当前资产匹配的插件扩展页；视频不提供扩展页。 */
const matchedPanels = computed(() => {
    const asset = current.value
    if (!asset || asset.kind === 'video') {
        return []
    }
    return matchedViewerPanels({
        albumId: props.albumId ?? asset.albumId,
        seq: asset.seq,
        filename: asset.filename,
        kind: asset.kind,
    })
})

/** 详情、标签与相似共用同一抽屉位，开合状态由 viewer 组合式统一管理。 */
const {
    infoOpen,
    tagOpen,
    similarOpen,
    infoPreferredPage,
    panelOpen,
    closePanels,
    toggleInfo,
    toggleTags,
    toggleFirstPanel,
} = useViewerPanels({
    trash: computed(() => props.trash === true),
    matchedPanels,
})

const isVideo = computed(() => current.value?.kind === 'video')
/** 覆盖项不属于当前列表，翻页在回到列表位置前不可用。 */
const hasPrev = computed(() => pinnedAsset.value === null && props.index > 0)
const hasNext = computed(() => pinnedAsset.value === null && props.index < props.items.length - 1)

/** 幻灯片：固定 5 秒一张，手动翻页后重置节奏。 */
const {
    playing: slideshow,
    toggle: toggleSlideshow,
    restart: restartSlideshow,
} = useViewerSlideshow({ hasNext, step })

const imageLoaded = ref(false)
const { sync: syncFullscreen, toggle: toggleFullscreen } = useWindowFullscreen()

/**
 * 当前真正显示的媒体地址。
 *
 * 只在切换资产时更新：父级刷新列表会给同一资产签发新的地址串，
 * 直接绑到 <img> 上会让图片反复重新解码、闪白。
 */
const displayUrl = ref<string | null>(null)

/** 编辑器实例：工具条「保存」与面板里的保存共用同一条路径。 */
const editorRef = ref<{ save: () => Promise<void> } | null>(null)

/**
 * 编辑会话与保存：未保存守卫、覆盖/另存/存入相册都在组合式内。
 *
 * 组件只保留模板 ref 与导航/提示回调；打开编辑器、导出结果与保存进度
 * 通过这里的状态驱动模板。
 */
const {
    editorOpen,
    editorSuspended,
    exitPrompt,
    editedBlob,
    editedSize,
    saveAsOpen,
    saveConfirmOpen,
    savingEdit,
    editing,
    editorRotation,
    imageSource,
    openEditor,
    saveCurrent,
    onEditorExit,
    onEditorDirty,
    onEditorPreview,
    onEditorExport,
    toggleEditorSuspended,
    requestNavigate,
    requestClose,
    openSaveAs,
    closeSaveConfirm,
    saveEditAs,
    cancelSaveAs,
    overwriteEdit,
    saveOverwrite,
    saveToPath,
    saveToAlbum,
    promptBack,
    promptDiscard,
    promptSave,
} = useViewerEdit({
    current,
    trash: computed(() => props.trash === true),
    rotation: () => rotation.value,
    editorRef,
    itemCount: () => props.items.length,
    displayUrl,
    closePanels,
    closeViewer: () => emit('close'),
    goToIndex: (index) => emit('update:index', index),
    showNotice,
    showImage,
    saveBytes: (request) => api.app.saveBytes(request),
    saveMediaAs: (request) => api.app.saveMediaAs(request),
})

/**
 * 切换资产：有未保存编辑时由组合式弹出确认。
 *
 * @param index 目标下标
 * @returns 无
 */
function navigateTo(index: number): void {
    requestNavigate(index)
}

/**
 * 退出查看器：有未保存编辑时由组合式弹出确认。
 *
 * @returns 无
 */
function requestViewerClose(): void {
    requestClose()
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
 * A/B 对比：按住反斜杠临时查看相邻图，工具栏可切并排与叠加。
 *
 * 对比对象只从相邻项推断；列表位置、视频、编辑态与相似覆盖项
 * 由组合式内部统一把关，任一项失效都会自动退出对比。
 */
const {
    compareAsset,
    compareUrl,
    mode: compareMode,
    opacity: compareOpacity,
    targetUrl: compareTargetUrl,
    available: compareAvailable,
    sideBySide: sideCompare,
    overlay: overlayCompare,
    setMode: setCompareMode,
    setOpacity: setCompareOpacity,
} = useViewerCompare({
    items: toRef(props, 'items'),
    index: toRef(props, 'index'),
    pinned: pinnedAsset,
    isVideo,
    editing,
})

/** 键位帮助浮层。 */
const helpOpen = ref(false)

/** 跳序号弹窗。 */
const jumpOpen = ref(false)
const jumpValue = ref('')

/** 打开「跳到第几张」。 */
function openJump(): void {
    jumpValue.value = String(props.index + 1)
    jumpOpen.value = true
}

/** 按输入序号跳转；越界自动夹到列表范围。 */
function confirmJump(): void {
    const value = Number.parseInt(jumpValue.value, 10)
    if (Number.isFinite(value)) {
        navigateTo(Math.min(Math.max(value - 1, 0), props.items.length - 1))
    }
    jumpOpen.value = false
}

/** 右键菜单状态；打开时屏蔽舞台上的边缘翻页。 */
const contextMenu = ref<{ x: number; y: number } | null>(null)

/** 换图令牌：解码较慢的旧请求返回时直接丢弃，不会把画面拉回上一张。 */
let displayToken = 0

/** 剪贴板操作的一次性提示。 */
const notice = ref<{ text: string; ok: boolean } | null>(null)
let noticeTimer: ReturnType<typeof setTimeout> | null = null

const zoomPercent = computed(() => Math.round(scale.value * 100))

/** 抽屉的无障碍名称，随当前展示的面板切换。 */
const panelLabel = computed(() => {
    if (similarOpen.value) {
        return t('similar.title')
    }
    return infoOpen.value ? t('viewer.info') : t('tags.panel')
})

/** 右键菜单条目；视频不提供复制图片。 */
const menuItems = computed(() => {
    const asset = current.value
    if (!asset) {
        return []
    }
    const items: { key: string; label: string; danger?: boolean }[] = []
    if (props.trash) {
        // 回收站只留恢复与复制：详情、标签、编辑都依赖活动资产的索引。
        items.push({ key: 'restore', label: t('asset.restore') })
        if (asset.kind !== 'video') {
            items.push({ key: 'copy', label: t('menu.copyImage') })
        }
        return items
    }
    if (asset.kind !== 'video') {
        items.push({ key: 'copy', label: t('menu.copyImage') })
        items.push({ key: 'edit', label: t('editor.title') })
    }
    items.push({ key: 'saveAs', label: t('saveAs.title') })
    items.push({
        key: 'favorite',
        label: asset.favorite ? t('menu.unfavorite') : t('menu.favorite'),
    })
    items.push({ key: 'tags', label: t('tags.panel') })
    // 相似检索基于图片向量索引，视频没有可检索的向量，不提供入口。
    if (asset.kind !== 'video') {
        items.push({ key: 'similar', label: t('similar.action') })
    }
    // 资产匹配的插件扩展页统一放进详情抽屉的滑块里，菜单直接打开对应页。
    for (const panel of matchedPanels.value) {
        items.push({ key: `panel:${panel.key}`, label: t(panel.labelKey) })
    }
    items.push({ key: 'info', label: t('viewer.info') })
    items.push({ key: 'delete', label: t('menu.delete'), danger: true })
    return items
})

/** 动图播放器实例：解码后由它返回画布节点。 */
const playerEl = ref<InstanceType<typeof AnimatedImagePlayer> | null>(null)

/** 工具条能力：按当前资产与回收站上下文拼装，未列入的入口不渲染。 */
const { taggerReady } = useModelStatus()
void ensureModelStatus()
const chromeCapabilities = computed<ViewerChromeCapability[]>(() => {
    const capabilities: ViewerChromeCapability[] = ['slideshow', 'close']
    const asset = current.value
    if (asset !== null && !isVideo.value) {
        capabilities.push('zoom')
    }
    if (!isVideo.value && playerEl.value?.supported === true) {
        capabilities.push('animate')
    }
    if (!props.trash && asset !== null) {
        capabilities.push('save', 'info', 'tags')
        if (!isVideo.value) {
            if (taggerReady.value) {
                capabilities.push('aiTag')
            }
            if (asset.originalUrl !== null) {
                capabilities.push('edit')
            }
        }
    }
    if (props.trash === true && asset !== null) {
        capabilities.push('restore')
    }
    return capabilities
})
/** 并排对比时左侧的原生图片节点。 */
const splitImageEl = ref<HTMLImageElement | null>(null)
/** 当前承载画面变换的节点；动图解码后是画布，其余情况是原生图片。 */
const imageEl = computed<HTMLElement | null>(
    () => playerEl.value?.image ?? splitImageEl.value ?? null,
)
/** 舞台节点：平移边界的视口尺寸从它读取。 */
const canvasEl = ref<HTMLElement | null>(null)

/** 缩放/平移/旋转状态机；相册、独立文件与插件查看器共用一份实现。 */
const surface = useViewerSurface({
    image: () => imageEl.value,
    stage: () => canvasEl.value,
    canPan: () => !editing.value,
    canZoom: () => !editing.value,
    // 触控板横向滑动 = 上一张 / 下一张（识别逻辑在 shouldZoomOnWheel）。
    onSwipe: (direction) => step(direction),
})
const {
    scale,
    panX,
    panY,
    rotation,
    dragging,
    fitMode,
    pointerIdle,
    transformStyle,
    setScale,
    zoomBy,
    setFitMode,
    notePointerActivity,
    rotate,
    syncTransform,
    onWheel: wheelSurface,
    onDoubleClick: doubleClickSurface,
    onPointerDown: pointerDownSurface,
    dispose: disposeSurface,
} = surface

/** 视频播放器实例：视频就绪后由它接管方向键等快捷键。 */
const videoPlayer = ref<{ handleKey: (event: KeyboardEvent) => boolean } | null>(null)
/** 热区叠加层实例：窗口级键盘事件转交它处理按住与连发。 */
const hotzone = ref<{ handleKey: (event: KeyboardEvent) => boolean } | null>(null)
/** 热区可见开关：按下时点亮，静置一小段时间后自行淡出。 */
const hotzoneVisible = ref(false)
let hotzoneTimer: ReturnType<typeof setTimeout> | null = null

/** 分P 跳转的摘要请求令牌：连续点击时只采纳最后一次结果。 */
let pinnedToken = 0

const devicePixelRatio = useDevicePixelRatio()

/** 舞台背景：先铺大档缩略图，原图解码完成后由 <img> 盖住。 */
const backdropStyle = computed(() => {
    const asset = current.value
    if (!asset) {
        return { backgroundImage: 'none' }
    }
    const url =
        pickThumbUrl(asset, devicePixelRatio.value > 1.5 ? 4096 : 2048) ??
        asset.thumbUrl ??
        asset.previewUrl ??
        asset.originalUrl
    // 缩略图缺失（或全部为空）时显式清空背景图，让样式表里的渐变兜底，
    // 而不是留下一块纯黑空洞。
    return { backgroundImage: url ? `url("${url}")` : 'none' }
})

/** WSAD 热区的当前设置：关闭时叠加层不显示，按键也不生效。 */
const hotzoneSettings = computed(() => keybindings.value.wsadHotzone)

/**
 * 单轴可移动的屏幕像素上限。
 *
 * 与拖动共用同一套边界：内容按 contain 居中，可移动距离是内容与视口差的一半；
 * 旋转 90°/270° 时宽高互换，先换再算。
 *
 * @param axis 轴
 * @returns 该轴上限（像素）
 */
function hotzoneLimit(axis: 'x' | 'y'): number {
    const element = imageEl.value
    const canvas = canvasEl.value
    if (!element || !canvas) {
        return 0
    }
    const swapped = Math.abs(rotation.value % 180) === 90
    const naturalWidth = swapped ? element.offsetHeight : element.offsetWidth
    const naturalHeight = swapped ? element.offsetWidth : element.offsetHeight
    return axis === 'x'
        ? viewerPanLimit(naturalWidth * scale.value, canvas.clientWidth)
        : viewerPanLimit(naturalHeight * scale.value, canvas.clientHeight)
}

/** 图片原点（未平移的左上角）在舞台坐标系里的位置。 */
const imageOrigin = computed(() => {
    const element = imageEl.value
    const canvas = canvasEl.value
    if (!element || !canvas) {
        return { left: 0, top: 0 }
    }
    const box = element.getBoundingClientRect()
    const view = canvas.getBoundingClientRect()
    // 变换之后的位置减去当前平移量，得到拖动与热区共用的原点。
    return { left: box.left - view.left - panX.value, top: box.top - view.top - panY.value }
})

/** 编辑画布的落位：与当前图片同位置、同尺寸，切换时不会跳一下。 */
const editorFrame = useEditorFrame(imageEl, canvasEl, editorOpen)

/** 热区叠加层的尺寸：图片未缩放时的显示框。 */
const hotzoneWidth = computed(() => imageEl.value?.offsetWidth ?? 0)
const hotzoneHeight = computed(() => imageEl.value?.offsetHeight ?? 0)

/** 热区是否显示：图片、缩放开合与开关都满足，且近期被驱动过。 */
const hotzoneActive = computed(
    () =>
        hotzoneVisible.value &&
        hotzoneSettings.value.enabled &&
        current.value !== null &&
        !isVideo.value &&
        imageLoaded.value,
)

/**
 * 让热区叠加层点亮，并重置淡出计时。
 *
 * @returns 无
 */
function flashHotzone(): void {
    hotzoneVisible.value = true
    if (hotzoneTimer !== null) {
        clearTimeout(hotzoneTimer)
    }
    hotzoneTimer = setTimeout(() => {
        hotzoneVisible.value = false
        hotzoneTimer = null
    }, hotzoneFlashMs)
}

/**
 * 沿屏幕方向平移一步，到达图片边界即停。
 *
 * 步长取自设置的 stepPx，单位是屏幕像素，与当前缩放无关；
 * 未放大时没有可移动空间，一步也走不动，叠加层照常反馈。
 *
 * @param payload 屏幕方向：dx/dy 为 -1/0/1
 * @returns 无
 */
function nudgeView(payload: { dx: number; dy: number }): void {
    if (!hotzoneSettings.value.enabled || isVideo.value || current.value === null) {
        return
    }
    flashHotzone()
    const element = imageEl.value
    const canvas = canvasEl.value
    if (!element || !canvas) {
        return
    }
    const stepPx = clampKeybindingStepPx(hotzoneSettings.value.stepPx)
    const next = nextHotzonePan(
        { x: panX.value, y: panY.value },
        { dx: payload.dx, dy: payload.dy },
        stepPx,
        { x: hotzoneLimit('x'), y: hotzoneLimit('y') },
    )
    if (next.x === panX.value && next.y === panY.value) {
        return
    }
    surface.setPan(next.x, next.y)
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

/** 缩放锁定：开启后换图保留倍率与旋转，只把平移归零。 */
const zoomLocked = ref(false)

/**
 * 取色模式：开启后把当前画面缓存到离屏画布，指针移动只读缓存。
 *
 * 指针位置换算、4096 上限缩放与缓存清理都在组合式内部，组件只接事件。
 */
const {
    on: probeOn,
    sample: probeSample,
    point: probePoint,
    toggle: toggleProbe,
    stop: stopProbe,
    onMove: onProbeMove,
    reset: resetProbe,
} = useViewerPixelProbe({ image: imageEl })

/** 重置缩放与平移。 */
function resetZoom(): void {
    surface.reset()
}

/** 切换缩放锁定。 */
function toggleZoomLock(): void {
    zoomLocked.value = !zoomLocked.value
}

/**
 * 双击在适应与 200% 之间切换；视频与编辑模式不改变缩放。
 *
 * @param event 鼠标事件
 * @returns 无
 */
function onDoubleClick(event: MouseEvent): void {
    if (editing.value || isVideo.value) {
        return
    }
    doubleClickSurface(event)
}

/**
 * 换图时重置视图；旋转一并归零。
 *
 * @returns 无
 */
function resetTransform(): void {
    if (zoomLocked.value) {
        surface.setPan(0, 0)
        return
    }
    resetZoom()
    surface.resetRotation()
}

/**
 * 回收站模式下恢复当前资产。
 *
 * @returns 无
 */
function restoreCurrent(): void {
    const asset = current.value
    if (!props.trash || !asset) {
        return
    }
    emit('restore', asset)
}

/**
 * 点击舞台空白：先关面板，面板已关闭时退出查看器。
 *
 * @param event 鼠标事件
 * @returns 无
 */
function onStageClick(event: MouseEvent): void {
    if (editing.value) {
        return
    }
    if (event.target !== event.currentTarget) {
        return
    }
    // 面板打开时，点背景不再只收面板，而是直接退出查看器。
    if (panelOpen.value) {
        requestViewerClose()
        return
    }
    requestViewerClose()
}

/**
 * 展示一条短暂的剪贴板状态提示。
 *
 * @param text 提示文案
 * @param ok 是否成功
 * @returns 无
 */
function showNotice(text: string, ok: boolean): void {
    if (noticeTimer !== null) {
        clearTimeout(noticeTimer)
    }
    notice.value = { text, ok }
    noticeTimer = setTimeout(() => {
        notice.value = null
        noticeTimer = null
    }, noticeDurationMs)
}

/** AI 打标进行中。 */
const aiTagging = ref(false)

/**
 * 对当前资产执行 AI 打标。
 *
 * 复用相册级打标路由，只传当前序号；完成后通知宿主刷新标签与筛选计数。
 *
 * @returns 无
 */
async function runAiTag(): Promise<void> {
    if (props.trash) {
        return
    }
    const asset = current.value
    if (!asset || asset.kind === 'video' || aiTagging.value) {
        return
    }
    aiTagging.value = true
    try {
        const result = await tagAlbumAssets(asset.albumId, [asset.seq], 1)
        showNotice(t('viewer.aiTagged', { count: result.tagged ?? 0 }), true)
        emit('tags-changed')
    } catch (caught) {
        showNotice(
            t('viewer.aiTagFailed', {
                reason: describeIpcError(caught, t('common.error')),
            }),
            false,
        )
    } finally {
        aiTagging.value = false
    }
}

/**
 * 把当前图片复制到系统剪贴板。
 *
 * @returns 无
 */
async function copyImage(): Promise<void> {
    const asset = current.value
    if (!asset || asset.kind === 'video' || !asset.originalUrl) {
        return
    }
    try {
        await api.app.copyImage(asset.originalUrl)
        showNotice(t('viewer.copied'), true)
    } catch (caught) {
        const reason =
            caught instanceof Error && caught.message ? caught.message : t('common.error')
        showNotice(t('viewer.copyFailed', { reason }), false)
    }
}

/**
 * 在指针位置打开右键菜单。
 *
 * @param event 鼠标事件
 * @returns 无
 */
function onContextMenu(event: MouseEvent): void {
    if (!current.value) {
        return
    }
    const target = event.target
    // 工具栏与侧边面板保留原生右键行为，避免误开舞台菜单。
    if (
        target instanceof HTMLElement &&
        (target.closest('.chrome') ||
            target.closest('.chrome-meta') ||
            target.closest('.viewer__drawer'))
    ) {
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
    const asset = current.value
    if (!asset) {
        return
    }
    if (key === 'restore') {
        emit('restore', asset)
    } else if (key === 'copy') {
        void copyImage()
    } else if (key === 'edit') {
        openEditor()
    } else if (key === 'saveAs') {
        openSaveAs()
    } else if (key === 'favorite') {
        emit('favorite', asset)
    } else if (key === 'tags') {
        tagOpen.value = true
        infoOpen.value = false
        similarOpen.value = false
    } else if (key === 'similar') {
        similarOpen.value = true
        infoOpen.value = false
        tagOpen.value = false
    } else if (key.startsWith('panel:')) {
        toggleInfo(key.slice('panel:'.length))
    } else if (key === 'info') {
        toggleInfo(null)
    } else if (key === 'delete') {
        emit('remove', asset)
    }
}

/**
 * 滚轮缩放；编辑模式下滚轮留给画笔面板。
 *
 * @param event 滚轮事件
 * @returns 无
 */
function onWheel(event: WheelEvent): void {
    if (editing.value) {
        return
    }
    wheelSurface(event)
}

/**
 * 放大后开始拖动；编辑模式下不接管指针。
 *
 * @param event 指针事件
 * @returns 无
 */
function onPointerDown(event: PointerEvent): void {
    if (editing.value) {
        return
    }
    pointerDownSurface(event)
}

/**
 * Step to another asset.
 *
 * @param delta Offset
 * @returns Nothing
 */
function step(delta: number): void {
    // 手动翻页会重置幻灯片节奏：否则刚翻完就可能立刻被计时器再推一张。
    restartSlideshow()
    // 编辑期间不切图：笔迹与裁剪都绑定在当前这张上。
    if (editing.value) {
        return
    }
    // 覆盖项不在列表里，翻页先落回宿主列表位置。
    if (pinnedAsset.value !== null) {
        pinnedToken += 1
        pinnedAsset.value = null
        return
    }
    navigateTo(props.index + delta)
}

/**
 * 切换到相似结果里的某张图片。
 *
 * 命中宿主列表时走查看器已有的翻页实现（emit update:index），
 * 否则记为展示覆盖项；两种情况下抽屉都保持打开并自动按新资产重新检索。
 *
 * @param asset 被点选的相似资产
 * @returns 无
 */
function switchToAsset(asset: AssetSummary): void {
    // 任何一次点选都要作废在途的摘要请求，避免旧结果随后覆盖当前资产。
    pinnedToken += 1
    const index = props.items.findIndex((item) => item.id === asset.id)
    if (index >= 0) {
        pinnedAsset.value = null
        navigateTo(index)
        return
    }
    pinnedAsset.value = asset
}

/**
 * 键盘路由：翻页、缩放、对比、视频与 WSAD 热区按键都交给组合式处理。
 *
 * 组件只提供当前状态与动作回调，避免键盘分支继续堆在单文件里。
 */
const { onKeydown, onKeyup } = useViewerKeyboard({
    editing,
    helpOpen,
    isVideo,
    videoPlayer,
    hotzone,
    compareAsset,
    items: toRef(props, 'items'),
    index: toRef(props, 'index'),
    scale,
    contextMenu,
    panelOpen,
    overrides: () => keybindings.value.overrides,
    handlers: {
        openJump,
        closePanels,
        requestClose: requestViewerClose,
        step,
        zoomIn: () => zoomBy(ZOOM_FACTOR),
        zoomOut: () => zoomBy(1 / ZOOM_FACTOR),
        resetZoom,
        actualSize: () => setFitMode('actual'),
        fill: () => setFitMode('fill'),
        rotate,
        toggleFullscreen,
        toggleInfo: () => toggleInfo(null),
        toggleFirstPanel,
        openEditor,
        remove: (asset) => {
            if (!props.trash) {
                emit('remove', asset)
            }
        },
    },
})
/**
 * 读取某个资产序号的摘要，供不在宿主列表窗口里的资产使用。
 *
 * 资产详情现在带签名原图地址（`originalUrl`），这里直接使用它：像素级原图可直接显示，
 * 编辑、覆盖与另存为也就不必再禁用。只有引擎没给出地址时才回退到 1024 档缩略图。
 *
 * @param albumId 相册 ID
 * @param seq 资产序号
 * @returns 可用于查看器展示的资产摘要
 * @throws {EngineRequestError} 引擎拒绝或资产不存在时抛出
 */
async function fetchPinnedSummary(albumId: string, seq: number): Promise<AssetSummary> {
    const info = await getAssetInfo(albumId, seq)
    const thumb = await requestData<{ data: string | null }>(
        createRequest(
            'GET',
            buildPath(getAssetThumbnailRoute, {
                albumId,
                seq,
                size: PINNED_THUMB_SIZE,
            }),
        ),
    )
    const thumbUrl = thumb.data === null ? null : `data:image/jpeg;base64,${thumb.data}`
    return {
        id: info.id,
        albumId: info.albumId,
        seq: info.seq,
        filename: info.filename,
        kind: info.kind,
        width: info.width,
        height: info.height,
        size: info.size,
        takenAt: info.takenAt,
        addedAt: info.addedAt,
        favorite: false,
        thumbUrl,
        thumbUrls: thumbUrl === null ? null : { [PINNED_THUMB_SIZE]: thumbUrl },
        previewUrl: info.previewUrl ?? null,
        originalUrl: info.originalUrl ?? null,
    }
}

/**
 * 跳到当前作品的某一页资产。
 *
 * 页在宿主列表窗口内时走已有的翻页实现；不在窗口内时另取摘要作为展示覆盖项，
 * 覆盖项自带 albumId 与 seq，抽屉会按新资产重新检索。
 *
 * @param seq 目标页在本相册里的资产序号
 * @returns 无
 */
async function openPageAsset(seq: number): Promise<void> {
    const albumId = current.value?.albumId ?? ''
    if (albumId === '') {
        return
    }
    // 同一序号在不同相册里可能指向别的资产，必须按相册一起匹配。
    const index = props.items.findIndex((item) => item.albumId === albumId && item.seq === seq)
    const token = (pinnedToken += 1)
    if (index >= 0) {
        pinnedAsset.value = null
        navigateTo(index)
        return
    }
    try {
        const summary = await fetchPinnedSummary(albumId, seq)
        if (token !== pinnedToken) {
            return
        }
        pinnedAsset.value = summary
    } catch {
        // 取不到摘要时保持当前资产，不跳到空白页。
    }
}

// 宿主切换列表位置时放弃相似结果的覆盖项，视图回到列表上的当前资产。
watch(
    () => props.index,
    () => {
        // 列表位置变化后旧摘要请求失效，防止它把视图拉回覆盖项。
        pinnedToken += 1
        pinnedAsset.value = null
        // 宿主换的是另一张图：详情抽屉收起，下次打开按新资产重新决定默认页。
        closePanels()
    },
)

watch(
    () => current.value?.id,
    () => {
        resetProbe()
        resetTransform()
        // 只有真正换图才更换地址；列表刷新带来的新签名地址不会让当前图重新解码。
        // 没有签名原图时（分P 覆盖项）退回缩略图，至少能看清这一页。
        void showImage(
            current.value?.previewUrl ??
                current.value?.originalUrl ??
                current.value?.thumbUrl ??
                null,
        )
        prefetchNeighbors()
    },
    { immediate: true },
)

/**
 * 换图：先解码再换 src。
 *
 * 旧图在解码期间保持可见（不清 opacity、不清 displayUrl），
 * 解码完成后再一次性换地址，切换时不会闪白或露出空占位。
 *
 * @param url 目标预览地址
 * @returns 无
 */
async function showImage(url: string | null): Promise<void> {
    const token = (displayToken += 1)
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
        // 解码失败也照样挂上，交给浏览器显示错误占位，比一直空着更可诊断。
    }
    if (token !== displayToken) {
        return
    }
    displayUrl.value = url
}

/**
 * Preload the adjacent thumbnails so stepping feels instant.
 *
 * @returns Nothing
 */
function prefetchNeighbors(): void {
    const count = props.items.length
    // 已到最后一张：请宿主续页，避免「翻到边界要等下页请求」。
    if (count > 0 && props.index + 1 >= count) {
        emit('request-more')
    }
    // 前后各预热两张：连续翻页时方向可预测，两张足够覆盖下一跳。
    const tier = devicePixelRatio.value > 1.5 ? 4096 : 2048
    for (const offset of [-2, -1, 1, 2]) {
        const neighbor = props.items[props.index + offset]
        const url = neighbor?.thumbUrls?.[tier] ?? neighbor?.thumbUrls?.[2048] ?? neighbor?.thumbUrl
        if (url) {
            const image = new Image()
            image.src = url
        }
    }
}

watch(
    current,
    (asset) => {
        if (!asset || asset.kind !== 'image') {
            return
        }
        // 按屏幕像素比预热查看器档位，下次打开直接命中缓存。
        const tier = devicePixelRatio.value > 1.5 ? 4096 : 2048
        void warmThumbnails(asset.albumId, tier, [asset.seq]).catch(() => undefined)
    },
    { immediate: true },
)

watch([scale, rotation, imageEl], () => {
    syncTransform()
})

/**
 * 按设置里的默认缩放方式摆放刚加载完成的图片。
 *
 * 图片元素按 `object-fit: contain` 布局，元素盒宽即 100% 时的显示宽度，
 * 因此「实际像素」的倍率等于原图宽度除以盒宽。
 *
 * @returns 无
 */
function applyDefaultZoom(): void {
    if (viewerDefaultZoom.value !== 'actual') {
        return
    }
    const element = imageEl.value
    const naturalWidth = naturalWidthOf(element)
    if (!element || element.clientWidth <= 0 || naturalWidth <= 0) {
        return
    }
    setScale(naturalWidth / element.clientWidth)
}

/**
 * Mark the image as loaded and apply the current transform.
 *
 * @returns Nothing
 */
function onImageLoad(): void {
    imageLoaded.value = true
    applyDefaultZoom()
    syncTransform()
}

onMounted(async () => {
    window.addEventListener('keydown', onKeydown)
    window.addEventListener('keyup', onKeyup)
    // 查询失败时按非全屏处理；窗口三键由组件自行订阅最大化状态。
    await syncFullscreen()
})

onBeforeUnmount(() => {
    stopProbe()
    window.removeEventListener('keydown', onKeydown)
    window.removeEventListener('keyup', onKeyup)
    disposeSurface()
    if (noticeTimer !== null) {
        clearTimeout(noticeTimer)
        noticeTimer = null
    }
    if (hotzoneTimer !== null) {
        clearTimeout(hotzoneTimer)
        hotzoneTimer = null
    }
})
</script>

<template>
    <ViewerShell
        :label="current?.filename ?? t('viewer.dialogLabel')"
        :root-class="['viewer', { 'viewer--panel': panelOpen, 'viewer--editing': editing }]"
        :close-on-esc="!panelOpen && !contextMenu && !helpOpen && !editing && exitPrompt === null"
        :trap-focus="!editing"
        @close="requestViewerClose"
        @contextmenu="onContextMenu"
    >
        <template #backdrop>
            <div class="viewer__backdrop" :style="backdropStyle" aria-hidden="true" />
            <div class="viewer__veil" aria-hidden="true" />
        </template>

        <ViewerChrome
            :zoom="zoomPercent"
            :fit-mode="fitMode"
            :capabilities="chromeCapabilities"
            :compare-ready="compareAvailable"
            :compare-mode="compareMode"
            :compare-opacity="compareOpacity"
            :zoom-locked="zoomLocked"
            :slideshow="slideshow"
            :animation-playing="playerEl?.playing ?? true"
            :animation-speed="playerEl?.speed ?? 1"
            :probe="probeOn"
            :dimension="current && !isVideo ? `${current.width} × ${current.height}` : null"
            :position="
                pinnedAsset === null
                    ? t('viewer.position', { current: index + 1, total: items.length })
                    : null
            "
            :ai-tagging="aiTagging"
            :info-active="infoOpen"
            :tags-active="tagOpen"
            :window-controls="true"
            :hidden="editing"
            :meta-hidden="editing"
            @zoom-in="zoomBy(ZOOM_FACTOR)"
            @zoom-out="zoomBy(1 / ZOOM_FACTOR)"
            @compare-mode="setCompareMode"
            @compare-opacity="setCompareOpacity"
            @help="helpOpen = true"
            @zoom-fit="resetZoom"
            @fit-mode="setFitMode"
            @toggle-zoom-lock="toggleZoomLock"
            @toggle-slideshow="toggleSlideshow"
            @toggle-animation="toggleAnimation"
            @cycle-animation-speed="cycleAnimationSpeed"
            @toggle-probe="toggleProbe"
            @zoom-change="onZoomPercent"
            @edit="openEditor"
            @save="saveCurrent"
            @info="toggleInfo(null)"
            @tags="toggleTags"
            @ai-tag="runAiTag"
            @restore="restoreCurrent"
            @close="requestViewerClose"
        >
            <template #window-controls>
                <ViewerWindowControls />
            </template>
        </ViewerChrome>

        <div
            class="viewer__stage"
            :class="{ 'viewer__stage--idle': pointerIdle }"
            @pointermove="
                (event) => {
                    notePointerActivity()
                    onProbeMove(event)
                }
            "
            @pointerleave="
                () => {
                    notePointerActivity()
                    probeSample = null
                    probePoint = null
                }
            "
        >
            <div
                v-if="!editing"
                class="viewer__edge viewer__edge--prev"
                :class="{ 'viewer__edge--disabled': !hasPrev }"
                @click="step(-1)"
            />
            <div
                v-if="!editing"
                class="viewer__edge viewer__edge--next"
                :class="{ 'viewer__edge--disabled': !hasNext }"
                @click="step(1)"
            />

            <div
                v-if="current"
                ref="canvasEl"
                class="viewer__canvas"
                :class="{ 'viewer__canvas--zoomed': scale > 1 }"
                role="img"
                :aria-label="current.filename"
                @click="onStageClick"
                @wheel.prevent="onWheel"
                @dblclick="onDoubleClick"
                @pointerdown="onPointerDown"
            >
                <VideoPlayer
                    v-if="isVideo && current"
                    ref="videoPlayer"
                    :album-id="current.albumId"
                    :seq="current.seq"
                    :original-url="current.originalUrl"
                />
                <!-- 并排对比：左右各半，两张图共用同一份缩放、平移与旋转。 -->
                <div v-else-if="sideCompare" class="viewer__split">
                    <div class="viewer__split-pane">
                        <img
                            v-if="imageSource"
                            ref="splitImageEl"
                            class="viewer__image viewer__split-image"
                            :class="{
                                'viewer__image--dragging': dragging,
                                'viewer__image--loaded': imageLoaded,
                            }"
                            :src="imageSource"
                            alt=""
                            draggable="false"
                            @load="onImageLoad"
                        />
                    </div>
                    <div class="viewer__split-pane viewer__split-pane--secondary">
                        <img
                            class="viewer__image viewer__image--loaded viewer__split-image"
                            :style="{ transform: transformStyle }"
                            :src="compareTargetUrl ?? ''"
                            alt=""
                            draggable="false"
                        />
                    </div>
                </div>
                <AnimatedImagePlayer
                    v-else-if="imageSource"
                    ref="playerEl"
                    class="viewer__image"
                    :class="{
                        'viewer__image--dragging': dragging,
                        'viewer__image--loaded': imageLoaded,
                    }"
                    :src="imageSource"
                    :filename="current?.filename ?? null"
                    :label="current?.filename ?? ''"
                    @load="onImageLoad"
                />
                <!-- 叠加对比：第二张按滑杆透明度盖在第一张上，变换与前景一致。 -->
                <img
                    v-if="overlayCompare"
                    class="viewer__compare viewer__compare--overlay"
                    :style="{ transform: transformStyle, opacity: compareOpacity / 100 }"
                    :src="compareTargetUrl ?? ''"
                    alt=""
                    draggable="false"
                />
                <!-- A/B 对比层：同一缩放与平移，松开 \ 立即移除。 -->
                <img
                    v-if="compareUrl && compareMode === 'off'"
                    class="viewer__compare"
                    :style="{ transform: transformStyle }"
                    :src="compareUrl"
                    alt=""
                    draggable="false"
                />
                <HotzoneOverlay
                    v-if="!isVideo"
                    ref="hotzone"
                    :active="hotzoneActive && !editing"
                    :x="imageOrigin.left + panX"
                    :y="imageOrigin.top + panY"
                    :width="hotzoneWidth"
                    :height="hotzoneHeight"
                    @nudge-offset="nudgeView"
                    @activity="flashHotzone"
                />
                <!-- 编辑层贴在图片原来的位置上：切换只是换承载层，底栏同时替换成编辑面板。 -->
                <Transition name="viewer-editor">
                    <ViewerEditor
                        v-if="editorOpen && current && !isVideo && current.originalUrl !== null"
                        ref="editorRef"
                        :open="editorOpen"
                        :suspended="editorSuspended"
                        :src="current.previewUrl ?? current.originalUrl"
                        :frame="editorFrame"
                        :width="current.width"
                        :height="current.height"
                        :filename="current.filename"
                        :initial-rotation="editorRotation"
                        @exit="onEditorExit"
                        @toggle-view="toggleEditorSuspended"
                        @preview="onEditorPreview"
                        @dirty="onEditorDirty"
                        @export="onEditorExport"
                    />
                </Transition>
            </div>

            <ViewerFilmstrip
                v-if="!editing && !isVideo && props.items.length > 1"
                class="viewer__filmstrip"
                :items="props.items"
                :index="props.index"
                :label="t('viewer.filmstrip')"
                @select="navigateTo"
            />

            <p
                v-if="notice"
                class="viewer__notice"
                :class="{ 'viewer__notice--error': !notice.ok }"
                role="status"
            >
                {{ notice.text }}
            </p>

            <div v-if="contextMenu" class="viewer__guard" aria-hidden="true" />
        </div>

        <Transition name="viewer-drawer">
            <aside
                v-if="panelOpen && current"
                class="viewer__drawer"
                role="complementary"
                :aria-label="panelLabel"
            >
                <ViewerInfoPanel
                    v-if="infoOpen"
                    :album-id="current.albumId"
                    :seq="current.seq"
                    :thumb-url="current.thumbUrl"
                    :filename="current.filename"
                    :kind="current.kind"
                    :preferred-page="infoPreferredPage ?? undefined"
                    @close="infoOpen = false"
                    @open-page="openPageAsset"
                    @navigate-author="requestViewerClose"
                    @navigate-tag="requestViewerClose"
                />
                <SimilarPanel
                    v-else-if="similarOpen"
                    :album-id="current.albumId"
                    :seq="current.seq"
                    :open="similarOpen"
                    @select="switchToAsset"
                />
                <ViewerTagPanel
                    v-else
                    :album-id="current.albumId"
                    :seq="current.seq"
                    @tags-changed="emit('tags-changed')"
                />
            </aside>
        </Transition>

        <PxDialog
            :open="jumpOpen"
            tone="media"
            :title="t('viewer.jumpTitle')"
            :ok-text="t('common.confirm')"
            :cancel-text="t('common.cancel')"
            @confirm="confirmJump"
            @cancel="jumpOpen = false"
        >
            <label class="viewer__jump">
                <span>{{ t('viewer.jumpLabel', { total: props.items.length }) }}</span>
                <PxInput v-model="jumpValue" inputmode="numeric" @keydown.enter="confirmJump" />
            </label>
        </PxDialog>

        <PxContextMenu
            :open="contextMenu !== null"
            :x="contextMenu?.x ?? 0"
            :y="contextMenu?.y ?? 0"
            :items="menuItems"
            @select="onMenuSelect"
            @close="contextMenu = null"
        />

        <SaveAsDialog
            :open="saveAsOpen"
            :allow-overwrite="current !== null"
            :filename="current?.filename ?? ''"
            :busy="savingEdit"
            @close="cancelSaveAs"
            @overwrite="saveOverwrite"
            @save-path="saveToPath"
            @save-album="saveToAlbum"
        />

        <SaveConfirmDialog
            :open="saveConfirmOpen"
            :filename="current?.filename ?? ''"
            :width="editedSize?.width ?? 0"
            :height="editedSize?.height ?? 0"
            :bytes="editedBlob?.size ?? 0"
            :busy="savingEdit"
            @close="closeSaveConfirm"
            @overwrite="overwriteEdit"
            @save-as="saveEditAs"
        />

        <EditExitDialog
            :open="exitPrompt !== null"
            :busy="savingEdit"
            @discard="promptDiscard"
            @save="promptSave"
            @back="promptBack"
        />

        <ViewerHelp :open="helpOpen" :overrides="keybindings.overrides" @close="helpOpen = false" />
    </ViewerShell>
</template>

<style scoped>
:global(.viewer) {
    position: fixed;
    z-index: var(--px-z-overlay);
    display: flex;
    flex-direction: column;
    overflow: hidden;
    background: var(--px-color-media-veil-flat);
    color: var(--px-color-text-on-accent);
    /* 遮罩只压暗并模糊身后的应用内容，不做整屏纯黑。 */
    backdrop-filter: blur(var(--px-media-blur-base)) saturate(var(--px-media-saturate));
    -webkit-backdrop-filter: blur(var(--px-media-blur-base)) saturate(var(--px-media-saturate));
    inset: 0;
}

/* 性能模式没有背景模糊，改用高不透明度底色保证可读性。 */
:global(html[data-visuals='performance'] .viewer) {
    background: var(--px-color-media-veil-strong);
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
}

/*
 * 背景模糊层：缩略图作为 background-image 由脚本按需写入。
 * 底下的渐变兜底保证缩略图缺失（或加载失败）时不会留下整块空白。
 */
.viewer__backdrop {
    position: absolute;
    z-index: 0;
    inset: -64px;
    background-color: var(--px-color-media-stage-deep);
    background-image: radial-gradient(
        circle at 50% 38%,
        var(--px-color-media-veil-strong),
        transparent 72%
    );
    background-position: center;
    background-size: cover;
    filter: blur(var(--px-media-blur-veil)) saturate(var(--px-media-saturate));
    /* 压低自身存在感，让身后的应用内容仍然是「背景」。 */
    opacity: 0.22;
    pointer-events: none;
    transform: scale(1.08);
}

.viewer__veil {
    position: absolute;
    z-index: 0;
    inset: 0;
    /* 只压顶部与底部的渐变，基底透明度由 .viewer 统一给，避免叠成整屏纯黑。 */
    background:
        linear-gradient(to bottom, var(--px-color-media-scrim-top), transparent 22%),
        linear-gradient(to top, var(--px-color-media-scrim-bottom), transparent 26%);
    pointer-events: none;
}

.viewer__probe {
    position: fixed;
    z-index: var(--px-z-modal);
    display: flex;
    align-items: center;
    gap: var(--px-space-8);
    padding: var(--px-space-4) var(--px-space-8);
    border: 1px solid var(--px-color-media-line-strong);
    border-radius: var(--px-radius-8);
    background: var(--px-color-media-panel-strong);
    color: var(--px-color-media-ink-1);
    font-size: var(--px-font-size-12);
    pointer-events: none;
}

.viewer__probe-swatch {
    width: 14px;
    height: 14px;
    border: 1px solid var(--px-color-media-line-strong);
    border-radius: var(--px-radius-4);
}

.viewer__stage {
    position: relative;
    z-index: 1;
    display: flex;
    flex: 1;
    min-height: 0;
    align-items: center;
    justify-content: center;
}

/*
 * 指针静止两秒后收起光标：看图时画面里只留图片，不挂一个箭头。
 * 舞台里的可交互元素都在本组件模板内，普通后代选择器已能覆盖，无需穿透。
 */
.viewer__stage--idle,
.viewer__stage--idle * {
    cursor: none;
}

/* 编辑层进出：只淡入淡出，画布不做位移，避免与查看器图片错层。 */
.viewer-editor-enter-active,
.viewer-editor-leave-active {
    transition: opacity 180ms var(--px-ease-standard);
}

.viewer-editor-enter-from,
.viewer-editor-leave-to {
    opacity: 0;
}

/* 抽屉展开时直接收窄画布右边界；绝对定位子元素不吃父级 padding，改右边距才真正让位。 */
.viewer__canvas {
    transition: right 220ms var(--px-ease-emphasized);
}

.viewer--panel .viewer__canvas {
    right: min(392px, calc(100% - var(--px-space-32)));
}

@media (max-width: 599px) {
    .viewer--panel .viewer__canvas {
        right: 0;
    }
}

/*
 * 媒体居中悬浮：上下各留出胶囊的呼吸位，左右 24px；
 * 舞台本身不画边框，胶囊是唯一的浮层。
 */
.viewer__canvas {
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

.viewer__canvas--zoomed {
    cursor: grab;
}

.viewer__canvas--zoomed:active {
    cursor: grabbing;
}

.viewer__jump {
    display: flex;
    align-items: center;
    gap: var(--px-space-12);
}

.viewer__compare {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: contain;
    pointer-events: none;
}

/* 叠加对比：改变不透明度时做一次短过渡，避免滑杆拖动时画面闪跳。 */
.viewer__compare--overlay {
    transition: opacity var(--px-motion-fast) var(--px-ease-standard);
}

/* 并排对比：两等分窗格，两张图各自等比缩放，中间用一条细线分隔。 */
.viewer__split {
    display: flex;
    width: 100%;
    height: 100%;
    align-items: stretch;
}

.viewer__split-pane {
    display: flex;
    min-width: 0;
    flex: 1 1 50%;
    align-items: center;
    justify-content: center;
    overflow: hidden;
}

.viewer__split-pane--secondary {
    border-inline-start: 1px solid var(--px-color-media-line-strong);
}

.viewer__split-image {
    max-width: 100%;
    max-height: 100%;
}

.viewer__image {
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

.viewer__image--loaded {
    opacity: 1;
}

/* 放大后不加投影：图片本身就是内容，不需要再模拟一层「框」。 */
.viewer__image--dragging {
    transition: none;
}

/*
 * 编辑时隐藏底下的原图：编辑层按当前旋转重新排版，尺寸与位置未必与原图重合，
 * 留着会让同一张图在舞台外再露出一份。用 visibility 而不是 display，
 * 编辑层的落位仍能靠它的实时矩形测量。
 */
.viewer--editing .viewer__image {
    visibility: hidden;
}

/* 减少动效偏好下图片不做位移与淡入过渡。 */
@media (prefers-reduced-motion: reduce) {
    .viewer__image {
        transition: none;
    }
}

/* 边缘热区：整条舞台高度可点击翻页，光标即指针形态。 */
.viewer__edge {
    position: absolute;
    z-index: 2;
    top: 0;
    bottom: 0;
    width: 56px;
}

.viewer__edge--prev {
    left: 0;
    /* 自定义左箭头指针，形状与翻页方向一致；不支持 SVG 指针时回退到系统双向箭头。 */
    cursor:
        url('../../assets/cursor-prev.svg') 16 16,
        w-resize;
}

.viewer__edge--next {
    right: 0;
    cursor:
        url('../../assets/cursor-next.svg') 16 16,
        e-resize;
}

/* 已是第一张/最后一张时不再提示可切换。 */
.viewer__edge--disabled {
    cursor: default;
}

/* 菜单打开时覆盖舞台，避免点击穿透到边缘热区造成翻页。 */
.viewer__filmstrip {
    position: absolute;
    z-index: var(--px-z-sticky);
    /* 让开底部元信息胶囊（高 27 + 底距 12 + 间距），否则会盖住缩略图下沿。 */
    bottom: calc(var(--px-space-12) + var(--px-space-40));
    left: 50%;
    transform: translateX(-50%);
}

.viewer__guard {
    position: absolute;
    z-index: 6;
    inset: 0;
}

.viewer__notice {
    position: absolute;
    z-index: 6;
    top: calc(var(--px-space-40) + var(--px-space-24));
    left: 50%;
    margin: 0;
    padding: var(--px-space-4) var(--px-space-12);
    border: 1px solid var(--px-color-media-line-strong);
    border-radius: var(--px-radius-16);
    background: var(--px-color-media-panel-soft);
    color: var(--px-color-text-on-accent);
    font-size: var(--px-font-size-12);
    white-space: nowrap;
    backdrop-filter: blur(var(--px-media-blur-base));
    transform: translateX(-50%);
}

.viewer__notice--error {
    color: var(--px-color-danger-fg);
}
.viewer__drawer {
    position: absolute;
    z-index: 5;
    top: calc(var(--px-space-40) + var(--px-space-24));
    right: var(--px-space-16);
    bottom: var(--px-space-16);
    display: flex;
    width: min(360px, calc(100% - var(--px-space-32)));
    overflow: hidden;
    border: 1px solid var(--px-color-media-line-strong);
    border-radius: var(--px-radius-20);
    background: var(--px-color-media-panel-strong);
    color: var(--px-color-text-on-accent);
    backdrop-filter: blur(var(--px-media-blur-thick)) saturate(var(--px-media-saturate));
    box-shadow: var(--px-color-media-shadow-3);
    -webkit-app-region: no-drag;
}

/*
 * 抽屉开合动画：只做透明度与位移，不参与布局。
 * 抽屉贴着右边缘，从右侧 16px 处滑入 + 轻微缩放，关闭时反向退出。
 */
.viewer-drawer-enter-active,
.viewer-drawer-leave-active {
    transition:
        opacity 160ms var(--px-ease-standard),
        transform 200ms var(--px-ease-emphasized);
}

.viewer-drawer-enter-from,
.viewer-drawer-leave-to {
    opacity: 0;
    transform: translateX(16px) scale(0.98);
}

@media (prefers-reduced-motion: reduce) {
    .viewer-drawer-enter-active,
    .viewer-drawer-leave-active {
        transition: opacity var(--px-motion-fast) linear;
    }

    .viewer-drawer-enter-from,
    .viewer-drawer-leave-to {
        transform: none;
    }
}

/* 高级视觉开启时的毛玻璃外壳：90% 不透明度，内容底板由面板自己取 80%。 */
html[data-visuals='full'] .viewer__drawer {
    background: var(--px-color-media-glass-outer);
}

/* 性能模式没有背景模糊，改用高不透明度底色保证文字对比度。 */
html[data-visuals='performance'] .viewer__drawer {
    background: var(--px-color-media-veil-strong);
}

@media (max-width: 599px) {
    .viewer__canvas {
        padding: calc(var(--px-space-40) + var(--px-space-16)) var(--px-space-8)
            calc(var(--px-space-40) + var(--px-space-8));
    }

    .viewer__edge {
        width: 40px;
    }
    .viewer__drawer {
        top: calc(var(--px-space-40) + var(--px-space-16));
        right: var(--px-space-8);
        bottom: var(--px-space-8);
        left: var(--px-space-8);
        width: auto;
    }
}
</style>
