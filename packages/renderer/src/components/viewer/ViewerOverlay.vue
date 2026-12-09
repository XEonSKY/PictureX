<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { buildPath, getAssetThumbnailRoute } from '@picturex/contracts'
import type { AssetSummary, KeybindingActionId } from '@picturex/contracts'
import { tagAlbumAssets } from '../../lib/api/ai'
import { warmThumbnails } from '../../lib/engine'
import { t } from '../../lib/i18n'
import { usePreferences } from '../../lib/preferences'
import { matchedViewerPanels } from '../../lib/plugin-registry'
import { pickThumbUrl, useDevicePixelRatio } from '../../lib/thumbnail-lod'
import type { CropRotation } from '../../lib/crop-geometry'
import { clampKeybindingStepPx } from '../../lib/keybinding-step'
import { matchesBinding } from '../../lib/keybindings'
import { nextHotzonePan } from '../../lib/hotzone-step'
import { viewerPanLimit, VIEWER_ZOOM_FACTOR } from '../../lib/viewer-zoom'
import { useViewerSurface } from '../../lib/viewer/surface'
import { compareNeighborIndex, type ViewerCompareMode } from '../../lib/viewer/compare'
import { useWindowFullscreen } from '../../lib/viewer/fullscreen'
import { mapToImagePixel, type PixelProbeSample } from '../../lib/viewer/pixel-probe'
import { naturalHeightOf, naturalWidthOf } from '../../lib/viewer/media-size'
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
import { copyAssetToAlbum, getAssetInfo, rewriteAsset } from '../../lib/api/assets'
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

const isVideo = computed(() => current.value?.kind === 'video')
/** 覆盖项不属于当前列表，翻页在回到列表位置前不可用。 */
const hasPrev = computed(() => pinnedAsset.value === null && props.index > 0)
const hasNext = computed(() => pinnedAsset.value === null && props.index < props.items.length - 1)

const infoOpen = ref(false)
const tagOpen = ref(false)
const similarOpen = ref(false)
/** 图片编辑对话框开关；编辑不自动保存，确认后才进入「覆盖 / 另存」选择。 */
const editorOpen = ref(false)
/** 编辑期间临时切回查看模式：编辑状态保留，只隐藏编辑层。 */
const editorSuspended = ref(false)
/** 编辑器实例：工具条「保存」与面板里的保存共用同一条路径。 */
const editorRef = ref<{ save: () => Promise<void> } | null>(null)
/** 编辑器里是否有未保存改动。 */
const editorDirty = ref(false)
/** 查看模式下用来替换原图的编辑预览（编辑器生成）。 */
const editorPreview = ref<string | null>(null)
/** 已导出编辑结果的预览地址（blob URL）。 */
const editedPreview = ref<string | null>(null)
/** 未保存编辑时的退出 / 切换确认。 */
const exitPrompt = ref<{ action: 'exit' | 'close' | 'index'; index?: number } | null>(null)
/** 保存成功后要继续执行的导航。 */
const pendingNavigation = ref<{ action: 'close' } | { action: 'index'; index: number } | null>(null)
/** 真正处于编辑交互：编辑已打开且没有临时切回查看模式。 */
const editing = computed(() => editorOpen.value && !editorSuspended.value)
/** 编辑结果；有值时「另存为」用它而不是原文件。 */
const editedBlob = ref<Blob | null>(null)
/** 编辑结果的像素尺寸，用于提示与文件名。 */
const editedSize = ref<{ width: number; height: number } | null>(null)
/** 另存为对话框开关。 */
const saveAsOpen = ref(false)
/** 编辑保存方式面板开关：编辑结果先在这里选覆盖或另存。 */
const saveConfirmOpen = ref(false)
/** 正在写盘，按钮转圈并禁止重复提交。 */
const savingEdit = ref(false)
const imageLoaded = ref(false)
const { sync: syncFullscreen, toggle: toggleFullscreen } = useWindowFullscreen()

/** A/B 对比时临时显示的相邻资产；按住 \ 期间有效。 */
const compareAsset = ref<AssetSummary | null>(null)

/** 对比图的地址：与前景同样优先预览图，其次原图与缩略图。 */
const compareUrl = computed<string | null>(() => {
    const asset = compareAsset.value
    return asset ? (asset.previewUrl ?? asset.originalUrl ?? asset.thumbUrl ?? null) : null
})

/** 对比模式：关闭、并排、叠加。 */
const compareMode = ref<ViewerCompareMode>('off')

/** 叠加对比时第二张的不透明度（0–100）。 */
const compareOpacity = ref(50)

/**
 * 对比模式的第二张。
 *
 * 只在队列相邻项里找图片：相似结果的覆盖项不属于列表，不参与对比；
 * 视频没有可比对的静止画面，同样不提供入口。
 */
const compareTarget = computed<AssetSummary | null>(() => {
    if (pinnedAsset.value !== null || isVideo.value) {
        return null
    }
    const index = compareNeighborIndex(
        props.index,
        props.items.length,
        (candidate) => props.items[candidate]?.kind === 'image',
    )
    return index === null ? null : (props.items[index] ?? null)
})

/** 对比图的展示地址：与前景同样优先预览图，其次原图与缩略图。 */
const compareTargetUrl = computed<string | null>(() => {
    const asset = compareTarget.value
    return asset ? (asset.previewUrl ?? asset.originalUrl ?? asset.thumbUrl ?? null) : null
})

/** 当前是否真的能进入对比：有相邻图片且不在编辑态。 */
const compareAvailable = computed(
    () => compareTargetUrl.value !== null && !editing.value && !isVideo.value,
)

/** 并排对比的渲染条件。 */
const sideCompare = computed(() => compareMode.value === 'side-by-side' && compareAvailable.value)

/** 叠加对比的渲染条件。 */
const overlayCompare = computed(() => compareMode.value === 'overlay' && compareAvailable.value)

/** 键位帮助浮层。 */
const helpOpen = ref(false)

/**
 * 切换对比模式。
 *
 * @param mode 目标模式
 * @returns 无
 */
function setCompareMode(mode: ViewerCompareMode): void {
    if (mode !== 'off' && !compareAvailable.value) {
        return
    }
    compareMode.value = mode
}

/**
 * 调整叠加不透明度并夹在 0–100。
 *
 * @param value 滑杆数值
 * @returns 无
 */
function setCompareOpacity(value: number): void {
    compareOpacity.value = Math.min(100, Math.max(0, Math.round(value)))
}

// 对比对象消失（翻到末项、切到视频、进入编辑）时自动退出对比，避免停在半屏空画。
watch(compareAvailable, (available) => {
    if (!available && compareMode.value !== 'off') {
        compareMode.value = 'off'
    }
})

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

/**
 * 当前真正显示的媒体地址。
 *
 * 只在切换资产时更新：父级刷新列表会给同一资产签发新的地址串，
 * 直接绑到 <img> 上会让图片反复重新解码、闪白。
 */
const displayUrl = ref<string | null>(null)

/** 换图令牌：解码较慢的旧请求返回时直接丢弃，不会把画面拉回上一张。 */
let displayToken = 0

/** 剪贴板操作的一次性提示。 */
const notice = ref<{ text: string; ok: boolean } | null>(null)
let noticeTimer: ReturnType<typeof setTimeout> | null = null

const zoomPercent = computed(() => Math.round(scale.value * 100))

/** 面板同一抽屉位互斥展示，详情、标签、相似三选一；插件扩展页在详情抽屉内。 */
const panelOpen = computed(() => infoOpen.value || tagOpen.value || similarOpen.value)

/** 进入编辑时的朝向：与查看器当前旋转保持一致，切换时不跳。 */
const editorRotation = computed<CropRotation>(
    () => (((rotation.value % 360) + 360) % 360) as CropRotation,
)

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

/**
 * 把 Blob 转成 data URL，交给引擎解码后写盘。
 *
 * @param blob 图片内容
 * @returns data URL
 */
function blobToDataUrl(blob: Blob): Promise<string> {
    return new Promise((resolve, reject) => {
        const reader = new FileReader()
        reader.onerror = () => reject(new Error(t('common.error')))
        reader.onload = () => {
            resolve(typeof reader.result === 'string' ? reader.result : '')
        }
        reader.readAsDataURL(blob)
    })
}

/**
 * 进入编辑模式：查看器就地切换成编辑器，不再另开对话框。
 *
 * 编辑时收起侧边抽屉与提示，画布与底部面板接管舞台。
 *
 * @returns 无
 */
function openEditor(): void {
    const asset = current.value
    if (props.trash || !asset || isVideo.value || !(asset.previewUrl ?? asset.originalUrl)) {
        return
    }
    // 已经有一次编辑会话（临时切回查看）时直接回到编辑，笔迹与图层都还在。
    if (editorOpen.value) {
        editorSuspended.value = false
        return
    }
    closePanels()
    editedBlob.value = null
    editedSize.value = null
    saveConfirmOpen.value = false
    saveAsOpen.value = false
    editorSuspended.value = false
    editorOpen.value = true
}

/**
 * 收起编辑会话：编辑器卸载，预览与未保存标记一并清掉。
 *
 * @returns 无
 */
function closeEditorSession(): void {
    editorOpen.value = false
    editorSuspended.value = false
    editorDirty.value = false
    editorPreview.value = null
}

/**
 * 设置已导出编辑结果的预览地址；旧的 blob URL 及时释放。
 *
 * @param url 预览地址，null 表示清空
 * @returns 无
 */
function setEditedPreview(url: string | null): void {
    const previous = editedPreview.value
    if (previous !== null && previous.startsWith('blob:') && previous !== url) {
        URL.revokeObjectURL(previous)
    }
    editedPreview.value = url
}

/**
 * 放弃这次编辑：收起会话、清掉导出结果与预览，画面回到原图。
 *
 * @returns 无
 */
function discardEdit(): void {
    closeEditorSession()
    editedBlob.value = null
    editedSize.value = null
    setEditedPreview(null)
}

/**
 * 编辑器的「退出编辑」：有改动先问要放弃还是保存，没有改动就直接收起。
 *
 * @returns 无
 */
function onEditorExit(): void {
    if (!editorOpen.value) {
        return
    }
    if (editorDirty.value) {
        exitPrompt.value = { action: 'exit' }
        return
    }
    discardEdit()
}

/**
 * 与编辑模式内的保存完全同一条路径：编辑器渲染并抛出 export。
 *
 * @returns 无
 */
async function requestEditorSave(): Promise<void> {
    await editorRef.value?.save()
}

/**
 * 工具条「保存」：有未保存编辑时走编辑器同款保存，否则按原文件另存为。
 *
 * @returns 无
 */
function saveCurrent(): void {
    if (editorOpen.value && editorDirty.value) {
        void requestEditorSave()
        return
    }
    openSaveAs()
}

/**
 * 记录编辑器的可见性改动。
 *
 * @param value 是否有未保存改动
 * @returns 无
 */
function onEditorDirty(value: boolean): void {
    editorDirty.value = value
}

/**
 * 记录编辑器给出的查看模式预览。
 *
 * @param url 预览 data URL
 * @returns 无
 */
function onEditorPreview(url: string): void {
    editorPreview.value = url
}

/** 查看模式下显示的地址：编辑结果 > 编辑器实时预览 > 原图。 */
const imageSource = computed(() => editedPreview.value ?? editorPreview.value ?? displayUrl.value)

/**
 * 切换资产前的守卫：有未保存编辑时先问，避免直接跳走丢内容。
 *
 * @param index 目标下标
 * @returns 无
 */
function navigateTo(index: number): void {
    if (index < 0 || index >= props.items.length) {
        return
    }
    if (editorOpen.value && editorDirty.value) {
        exitPrompt.value = { action: 'index', index }
        return
    }
    emit('update:index', index)
}

/**
 * 退出查看器前的守卫：有未保存编辑时先问。
 *
 * @returns 无
 */
function requestViewerClose(): void {
    if (editorOpen.value && editorDirty.value) {
        exitPrompt.value = { action: 'close' }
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
 * 确认弹窗选择「返回」：继续编辑。
 *
 * @returns 无
 */
function promptBack(): void {
    exitPrompt.value = null
}

/**
 * 确认弹窗选择「放弃」：丢弃编辑，然后继续原来的切换 / 退出。
 *
 * @returns 无
 */
function promptDiscard(): void {
    const prompt = exitPrompt.value
    exitPrompt.value = null
    discardEdit()
    if (!prompt) {
        return
    }
    if (prompt.action === 'close') {
        emit('close')
        return
    }
    if (prompt.action === 'index') {
        emit('update:index', prompt.index ?? 0)
    }
}

/**
 * 确认弹窗选择「保存」：走编辑器同款保存，保存成功后继续原来的切换 / 退出。
 *
 * @returns 无
 */
async function promptSave(): Promise<void> {
    const prompt = exitPrompt.value
    exitPrompt.value = null
    if (prompt && prompt.action !== 'exit') {
        pendingNavigation.value =
            prompt.action === 'close'
                ? { action: 'close' }
                : { action: 'index', index: prompt.index ?? 0 }
    }
    await requestEditorSave()
}

/**
 * 在编辑与查看模式之间切换；笔迹、图层与帧全部保留。
 *
 * @returns 无
 */
function toggleEditorSuspended(): void {
    if (!editorOpen.value) {
        return
    }
    editorSuspended.value = !editorSuspended.value
}

/**
 * 收起编辑器并进入「覆盖 / 另存」选择。
 *
 * @param payload 编辑器导出的图片内容
 * @returns 无
 */
function onEditorExport(payload: {
    blob: Blob
    width: number
    height: number
    format: 'png' | 'jpeg' | 'webp' | 'gif'
}): void {
    editedBlob.value = payload.blob
    editedSize.value = { width: payload.width, height: payload.height }
    // 会话收起后画面仍然显示编辑结果，直到保存完成或放弃。
    setEditedPreview(URL.createObjectURL(payload.blob))
    closeEditorSession()
    saveConfirmOpen.value = true
}

/** 打开「另存为」，不经过编辑时直接保存原文件。 */
function openSaveAs(): void {
    if (props.trash || !current.value) {
        return
    }
    editedBlob.value = null
    editedSize.value = null
    saveConfirmOpen.value = false
    saveAsOpen.value = true
}

/** 另存为对话框关闭时清掉编辑结果，避免下次误用。 */
function closeSaveAs(): void {
    saveAsOpen.value = false
    saveConfirmOpen.value = false
    editedBlob.value = null
    editedSize.value = null
}

/**
 * 保存成功：收起两个对话框、清掉预览，并执行挂起的导航。
 *
 * @returns 无
 */
function finishSaved(): void {
    closeSaveAs()
    setEditedPreview(null)
    runPendingNavigation()
}

/**
 * 放弃保存：清掉编辑结果与预览，取消挂起的导航。
 *
 * @returns 无
 */
function abandonSave(): void {
    closeSaveAs()
    setEditedPreview(null)
    pendingNavigation.value = null
}

/**
 * 执行保存成功后挂起的关闭或翻页。
 *
 * @returns 无
 */
function runPendingNavigation(): void {
    const navigation = pendingNavigation.value
    pendingNavigation.value = null
    if (!navigation) {
        return
    }
    if (navigation.action === 'close') {
        emit('close')
        return
    }
    emit('update:index', navigation.index)
}

/**
 * 关闭保存方式面板并丢弃编辑结果；写入中不响应，避免半途清空。
 *
 * @returns 无
 */
function closeSaveConfirm(): void {
    if (savingEdit.value) {
        return
    }
    abandonSave()
}

/**
 * 从保存面板进入另存为：与工具栏的另存为完全一致。
 *
 * @returns 无
 */
function saveEditAs(): void {
    saveConfirmOpen.value = false
    saveAsOpen.value = true
}

/**
 * 取消另存为：还有编辑结果时回到保存方式面板，避免放弃编辑。
 *
 * @returns 无
 */
function cancelSaveAs(): void {
    saveAsOpen.value = false
    if (editedBlob.value !== null && !savingEdit.value) {
        saveConfirmOpen.value = true
        return
    }
    abandonSave()
}

/**
 * 覆盖原图：写入成功后才收起保存面板，失败时保留面板便于重试。
 *
 * @returns 无
 */
async function overwriteEdit(): Promise<void> {
    if (savingEdit.value) {
        return
    }
    await saveOverwrite()
    if (editedBlob.value === null) {
        saveConfirmOpen.value = false
    }
}

/**
 * 取路径里的文件名，提示条只显示名字，避免整条长路径撑爆版面。
 *
 * @param path 绝对路径
 * @returns 文件名
 */
function baseName(path: string): string {
    return path.split(/[\\/]/).pop() ?? path
}

/** 编辑结果的建议文件名：保留原名并换成导出格式的扩展名。 */
function editedFileName(format: string): string {
    const name = current.value?.filename ?? 'image'
    const base = name.replace(/\.[^.]+$/, '')
    return `${base}-edited.${format === 'jpeg' ? 'jpg' : format}`
}

/**
 * 用编辑结果覆盖原图，成功后立刻刷新画面。
 *
 * @returns 无
 */
async function saveOverwrite(): Promise<void> {
    const asset = current.value
    const blob = editedBlob.value
    if (!asset || !blob || savingEdit.value) {
        return
    }
    savingEdit.value = true
    try {
        const dataUrl = await blobToDataUrl(blob)
        const updated = await rewriteAsset(asset.albumId, asset.seq, dataUrl)
        // 覆盖后签名地址里的内容指纹变了，先解码再上屏，避免闪一帧空白。
        if (updated.previewUrl ?? updated.originalUrl) {
            await showImage(updated.previewUrl ?? updated.originalUrl)
        }
        showNotice(t('saveAs.done', { path: updated.filename }), true)
        finishSaved()
    } catch (caught) {
        showNotice(describeIpcError(caught, t('common.error')), false)
    } finally {
        savingEdit.value = false
    }
}

/**
 * 把编辑结果另存到用户选择的位置。
 *
 * @returns 无
 */
async function saveToPath(): Promise<void> {
    const asset = current.value
    if (!asset || savingEdit.value) {
        return
    }
    savingEdit.value = true
    try {
        const blob = editedBlob.value
        if (blob) {
            const bytes = new Uint8Array(await blob.arrayBuffer())
            const saved = await api.app.saveBytes({
                bytes,
                suggestedName: editedFileName(blob.type.split('/')[1] ?? 'png'),
            })
            if (saved) {
                showNotice(t('saveAs.done', { path: baseName(saved.path) }), true)
                finishSaved()
            }
            return
        }
        if (!asset.originalUrl) {
            return
        }
        const saved = await api.app.saveMediaAs({
            sourceUrl: asset.originalUrl,
            suggestedName: asset.filename,
        })
        if (saved) {
            showNotice(t('saveAs.done', { path: baseName(saved.path) }), true)
            finishSaved()
        }
    } catch (caught) {
        showNotice(describeIpcError(caught, t('common.error')), false)
    } finally {
        savingEdit.value = false
    }
}

/**
 * 把当前图片存入另一个相册；有编辑结果时存入编辑后的版本。
 *
 * @param targetAlbumId 目标相册 ID
 * @returns 无
 */
async function saveToAlbum(targetAlbumId: string, targetName: string): Promise<void> {
    const asset = current.value
    if (!asset || savingEdit.value) {
        return
    }
    savingEdit.value = true
    try {
        const dataUrl = editedBlob.value ? await blobToDataUrl(editedBlob.value) : undefined
        await copyAssetToAlbum(asset.albumId, asset.seq, targetAlbumId, dataUrl)
        showNotice(t('saveAs.albumDone', { name: targetName }), true)
        finishSaved()
    } catch (caught) {
        showNotice(describeIpcError(caught, t('common.error')), false)
    } finally {
        savingEdit.value = false
    }
}

/** 缩放锁定：开启后换图保留倍率与旋转，只把平移归零。 */
const zoomLocked = ref(false)

/** 取色模式：开启后在图片上移动指针即显示像素坐标与颜色。 */
const probeOn = ref(false)
/** 当前取样结果。 */
const probeSample = ref<PixelProbeSample | null>(null)
/** 取色提示跟随指针的位置。 */
const probePoint = ref<{ x: number; y: number } | null>(null)
/** 原图像素缓存：进入取色时把当前图画到离屏画布，避免每次移动都解码。 */
let probePixels: ImageData | null = null
/** 缓存相对原图的缩放比（超大图按 4096 采样）。 */
let probeScale = 1

/**
 * 关闭取色并清理缓存。
 *
 * @returns 无
 */
function stopProbe(): void {
    probeOn.value = false
    probeSample.value = null
    probePoint.value = null
    probePixels = null
    probeScale = 1
}

/**
 * 为当前图建立像素缓存。
 *
 * @returns 无
 */
function buildProbePixels(): void {
    const element = imageEl.value
    if (!(element instanceof HTMLImageElement || element instanceof HTMLCanvasElement)) {
        probePixels = null
        probeScale = 1
        return
    }
    const naturalWidth = naturalWidthOf(element)
    const naturalHeight = naturalHeightOf(element)
    probePixels = null
    probeScale = 1
    if (naturalWidth === 0 || naturalHeight === 0) {
        return
    }
    const max = 4096
    const scale = Math.min(1, max / Math.max(naturalWidth, naturalHeight))
    const width = Math.max(1, Math.round(naturalWidth * scale))
    const height = Math.max(1, Math.round(naturalHeight * scale))
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const context = canvas.getContext('2d', { willReadFrequently: true })
    if (!context) {
        return
    }
    try {
        context.drawImage(element, 0, 0, width, height)
        probePixels = context.getImageData(0, 0, width, height)
        probeScale = scale
    } catch {
        // 跨源绘制失败（理论上不会发生）：取色静默不可用。
        probePixels = null
    }
}

/**
 * 切换取色模式。
 *
 * @returns 无
 */
function toggleProbe(): void {
    if (probeOn.value) {
        stopProbe()
        return
    }
    probeOn.value = true
    buildProbePixels()
}

/**
 * 指针移动时取样。
 *
 * @param event 指针事件
 * @returns 无
 */
function onProbeMove(event: PointerEvent): void {
    if (!probeOn.value) {
        return
    }
    const element = imageEl.value
    if (!element || !probePixels) {
        return
    }
    const rect = element.getBoundingClientRect()
    const point = mapToImagePixel(
        rect,
        { width: naturalWidthOf(element), height: naturalHeightOf(element) },
        event.clientX,
        event.clientY,
    )
    if (!point) {
        probeSample.value = null
        probePoint.value = null
        return
    }
    const sx = Math.min(probePixels.width - 1, Math.floor(point.x * probeScale))
    const sy = Math.min(probePixels.height - 1, Math.floor(point.y * probeScale))
    const offset = (sy * probePixels.width + sx) * 4
    const data = probePixels.data
    probeSample.value = {
        x: point.x,
        y: point.y,
        r: data[offset] ?? 0,
        g: data[offset + 1] ?? 0,
        b: data[offset + 2] ?? 0,
        a: data[offset + 3] ?? 0,
    }
    probePoint.value = { x: event.clientX, y: event.clientY }
}

/** 幻灯片是否在播放；固定 5 秒一张，到末尾自动停。 */
const slideshow = ref(false)
/** 幻灯片定时器。 */
let slideshowTimer: ReturnType<typeof setInterval> | null = null

/** 停止幻灯片并清掉定时器。 */
function stopSlideshow(): void {
    slideshow.value = false
    if (slideshowTimer !== null) {
        clearInterval(slideshowTimer)
        slideshowTimer = null
    }
}

/** 切换幻灯片：开始前先停掉旧计时，避免叠加。 */
function toggleSlideshow(): void {
    if (slideshow.value) {
        stopSlideshow()
        return
    }
    if (!hasNext.value) {
        return
    }
    slideshow.value = true
    slideshowTimer = setInterval(() => {
        if (!hasNext.value) {
            stopSlideshow()
            return
        }
        step(1)
    }, 5000)
}

watch(hasNext, (value) => {
    if (!value) {
        stopSlideshow()
    }
})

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

/** 详情抽屉默认打开的扩展页键：每次打开时按入口场景重新决定。 */
const infoPreferredPage = ref<string | null>(null)

/**
 * 打开或收起详情面板；与标签面板同一抽屉位互斥。
 *
 * 面板已打开时再按一次即收起，因此每次打开都要重新判定默认页。
 *
 * @param preferredPage 默认扩展页键；为空表示本地详情
 * @returns 无
 */
function toggleInfo(preferredPage: string | null = null): void {
    // 回收站资产没有活动索引，详情与标签都取不到数据。
    if (props.trash) {
        return
    }
    if (infoOpen.value && infoPreferredPage.value === preferredPage) {
        infoOpen.value = false
        return
    }
    infoPreferredPage.value = preferredPage
    infoOpen.value = true
    tagOpen.value = false
    similarOpen.value = false
}

/**
 * 切换标签面板；与详情面板同一抽屉位互斥。
 *
 * @returns 无
 */
function toggleTags(): void {
    if (props.trash) {
        return
    }
    tagOpen.value = !tagOpen.value
    if (tagOpen.value) {
        infoOpen.value = false
        similarOpen.value = false
    }
}

/**
 * 打开详情抽屉里的第一个插件扩展页；没有匹配页时不响应。
 *
 * @returns 无
 */
function toggleFirstPanel(): void {
    const panel = matchedPanels.value[0]
    if (!panel) {
        return
    }
    if (infoOpen.value && infoPreferredPage.value === panel.key) {
        infoOpen.value = false
        return
    }
    toggleInfo(panel.key)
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
 * 关闭所有侧边面板。
 *
 * @returns 无
 */
function closePanels(): void {
    infoOpen.value = false
    tagOpen.value = false
    similarOpen.value = false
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
    if (slideshow.value && slideshowTimer !== null) {
        clearInterval(slideshowTimer)
        slideshowTimer = setInterval(() => {
            if (!hasNext.value) {
                stopSlideshow()
                return
            }
            step(1)
        }, 5000)
    }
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
 * Check whether the event target accepts text input.
 *
 * @param event Keyboard event
 * @returns True when typing in an editable control
 */
function isEditing(event: KeyboardEvent): boolean {
    const target = event.target
    if (!(target instanceof HTMLElement)) {
        return false
    }
    return target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)
}

/**
 * Handle keyboard navigation and view shortcuts.
 *
 * @param event Keyboard event
 * @returns Nothing
 */
function matchesAction(event: KeyboardEvent, action: KeybindingActionId): boolean {
    return matchesBinding(event, action, keybindings.value.overrides)
}

/**
 * 松开反斜杠即结束对比。
 *
 * @param event 键盘事件
 * @returns 无
 */
function onKeyup(event: KeyboardEvent): void {
    if (event.key === '\\') {
        compareAsset.value = null
    }
}

function onKeydown(event: KeyboardEvent): void {
    // Ctrl/Cmd+G 跳序号：长序列里比一张张翻更快。
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'g') {
        event.preventDefault()
        openJump()
        return
    }
    if (event.metaKey || event.ctrlKey || event.altKey) {
        return
    }
    // 编辑模式下的按键（Esc 退出、撤销、保存）由编辑器自己处理。
    if (editing.value) {
        return
    }
    if (event.key !== 'Escape' && isEditing(event)) {
        return
    }
    // 问号打开键位帮助；帮助打开期间只响应 Esc 与再次按问号，避免下层继续翻页。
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
    // 视频就绪后由播放器接管空格、方向键、M、F 与逐帧键；
    // 未就绪时返回 false，左右方向键仍是查看器的上一张/下一张。
    // 只有播放器真正消费掉的键才在这里截断：否则 Esc、i、Delete 会被视频模式吞掉，
    // 表现为「放着视频时按 Esc 关不掉查看器」。
    if (isVideo.value && videoPlayer.value?.handleKey(event) === true) {
        event.preventDefault()
        return
    }
    // WSAD 热区：前面的输入框与修饰键过滤已生效，这里只处理纯字母按键。
    if (hotzone.value?.handleKey(event) === true) {
        event.preventDefault()
        return
    }
    if (event.key === '\\' && compareAsset.value === null) {
        // 按住反斜杠临时切到相邻一张：同缩放、同平移，用来比对对焦与表情。
        const previous = props.items[props.index - 1]
        const next = props.items[props.index + 1]
        const candidate = previous?.kind === 'image' ? previous : next
        if (candidate?.kind === 'image') {
            compareAsset.value = candidate
            event.preventDefault()
        }
        return
    }
    if (matchesAction(event, 'viewer.close')) {
        // 逐层退出：菜单 → 侧边面板 → 查看器。
        if (contextMenu.value) {
            contextMenu.value = null
        } else if (panelOpen.value) {
            closePanels()
        } else {
            requestViewerClose()
        }
    } else if (matchesAction(event, 'viewer.prev')) {
        step(-1)
    } else if (matchesAction(event, 'viewer.next')) {
        step(1)
    } else if ((event.key === 'a' || event.key === 'A') && scale.value <= 1) {
        event.preventDefault()
        step(-1)
    } else if ((event.key === 'd' || event.key === 'D') && scale.value <= 1) {
        event.preventDefault()
        step(1)
    } else if (matchesAction(event, 'viewer.zoomIn') || event.key === '+') {
        event.preventDefault()
        zoomBy(ZOOM_FACTOR)
    } else if (matchesAction(event, 'viewer.zoomOut') || event.key === '_') {
        event.preventDefault()
        zoomBy(1 / ZOOM_FACTOR)
    } else if (matchesAction(event, 'viewer.zoomReset')) {
        resetZoom()
    } else if (matchesAction(event, 'viewer.actualSize')) {
        setFitMode('actual')
    } else if (matchesAction(event, 'viewer.fill')) {
        setFitMode('fill')
    } else if (matchesAction(event, 'viewer.rotate')) {
        rotate()
    } else if (event.key === 'f' || event.key === 'F') {
        void toggleFullscreen()
    } else if (matchesAction(event, 'viewer.toggleInfo')) {
        toggleInfo(null)
    } else if (matchesAction(event, 'viewer.togglePixiv')) {
        toggleFirstPanel()
    } else if (matchesAction(event, 'viewer.edit')) {
        openEditor()
    } else if (matchesAction(event, 'viewer.delete')) {
        const asset = current.value
        // 回收站里的资产只能恢复，Delete 不改变状态。
        if (asset && !props.trash) {
            event.preventDefault()
            emit('remove', asset)
        }
    }
}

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
        if (probeOn.value) {
            probeSample.value = null
            probePoint.value = null
        }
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
    stopSlideshow()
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
