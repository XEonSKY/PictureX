<script setup lang="ts">
import { computed, defineAsyncComponent, onBeforeUnmount, onMounted, ref, toRef } from 'vue'
import type { AssetSummary } from '../../contracts'
import { t } from '../../util/i18n'
import { usePreferences } from '../../util/preferences'
import { matchedPixivViewerPanels } from '../../pixiv/module'
import { useDevicePixelRatio } from '../../util/thumbnail-lod'
import { VIEWER_ZOOM_FACTOR } from '../../util/viewer-zoom'
import { useViewerSurface } from '../../util/viewer/surface'
import { useWindowFullscreen } from '../../util/viewer/fullscreen'
import { useViewerCompare } from '../../util/viewer/use-viewer-compare'
import { useViewerPanels } from '../../util/viewer/use-viewer-panels'
import { useViewerKeyboard } from '../../util/viewer/use-viewer-keyboard'
import { useViewerSlideshow } from '../../util/viewer/use-viewer-slideshow'
import { useViewerEdit } from '../../util/viewer/use-viewer-edit'
import { useViewerPixelProbe } from '../../util/viewer/use-pixel-probe'
import { useViewerActions } from '../../util/viewer/use-viewer-actions'
import { useViewerHotzone } from '../../util/viewer/use-viewer-hotzone'
import { useViewerPinnedAsset } from '../../util/viewer/use-viewer-pinned-asset'
import { useViewerDisplay } from '../../util/viewer/use-viewer-display'
import { useViewerTransform } from '../../util/viewer/use-viewer-transform'
import { useViewerChrome } from '../../util/viewer/use-viewer-chrome'
import { PxDialog, PxInput } from '../../design-system'
import PxContextMenu from '../PxContextMenu.vue'
import ViewerInfoPanel from '../ViewerInfoPanel.vue'
import ViewerTagPanel from '../ViewerTagPanel.vue'
import SimilarPanel from './SimilarPanel.vue'
import ViewerChrome from './ViewerChrome.vue'
import ViewerFilmstrip from './ViewerFilmstrip.vue'
import ViewerHelp from './ViewerHelp.vue'
import ViewerShell from './ViewerShell.vue'
import AnimatedImagePlayer from './AnimatedImagePlayer.vue'
import HotzoneOverlay from './HotzoneOverlay.vue'
// 编辑器与视频播放器只在对应媒体类型激活时挂载，异步加载缩小查看器 chunk。
const ViewerEditor = defineAsyncComponent(() => import('./ViewerEditor.vue'))
import SaveAsDialog from './SaveAsDialog.vue'
import SaveConfirmDialog from './SaveConfirmDialog.vue'
import EditExitDialog from './EditExitDialog.vue'
const VideoPlayer = defineAsyncComponent(() => import('../VideoPlayer.vue'))
import ViewerWindowControls from '../ViewerWindowControls.vue'
import { useEditorFrame } from '../../util/use-editor-frame'
import { ensureModelStatus, useModelStatus } from '../../util/model-status'
/** Component props. */
const props = defineProps<{
    /** Asset list. */
    items: AssetSummary[]
    /** Current index. */
    index: number
    /** 所属相册 ID；作为 Pixiv 扩展页的上下文 */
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
/** 缩放范围 5% ~ 2000%，滚轮与按钮共用乘法步进（边界在 lib/viewer-zoom）。 */
const ZOOM_FACTOR = VIEWER_ZOOM_FACTOR
const api = window.picturex
/** 渲染层共享偏好：初始缩放与键位（含 WSAD 热区）都由设置页控制。 */
const { viewerDefaultZoom, keybindings } = usePreferences()
/** 当前展示资产（含不在宿主列表窗口里的覆盖项）。 */
const { pinnedAsset, current, switchToAsset, openPageAsset, resetPinned } = useViewerPinnedAsset({
    items: () => props.items,
    index: () => props.index,
    baseCurrent: () => props.items[props.index] ?? null,
    navigateTo: (index) => navigateTo(index),
    closePanels: () => closePanels(),
})
/** 当前资产匹配的 Pixiv 扩展页；视频不提供扩展页。 */
const matchedPanels = computed(() => {
    const asset = current.value
    if (!asset || asset.kind === 'video') {
        return []
    }
    return matchedPixivViewerPanels({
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

/** 动图播放器实例：解码后由它返回画布节点。 */
const playerEl = ref<InstanceType<typeof AnimatedImagePlayer> | null>(null)
/** 并排对比时左侧的原生图片节点。 */
const splitImageEl = ref<HTMLImageElement | null>(null)
/** 舞台节点：平移边界的视口尺寸从它读取。 */
const canvasEl = ref<HTMLElement | null>(null)
/** 当前承载画面变换的节点；动图解码后是画布，其余情况是原生图片。 */
const imageEl = computed<HTMLElement | null>(
    () => playerEl.value?.image ?? splitImageEl.value ?? null,
)
/** 视频播放器实例：视频就绪后由它接管方向键等快捷键。 */
const videoPlayer = ref<{ handleKey: (event: KeyboardEvent) => boolean } | null>(null)
/** 热区叠加层实例：窗口级键盘事件转交它处理按住与连发。 */
const hotzone = ref<{ handleKey: (event: KeyboardEvent) => boolean } | null>(null)

/** 缩放/平移/旋转状态机；相册、独立文件与模块查看器共用一份实现。 */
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
    dispose: disposeSurface,
} = surface

/** 变换交互：缩放锁定、双击、滚轮/拖动与换图重置。 */
const {
    zoomLocked,
    zoomPercent,
    resetZoom,
    toggleZoomLock,
    onZoomPercent,
    onDoubleClick,
    resetTransform,
    onWheel,
    onPointerDown,
} = useViewerTransform({
    surface,
    editing: () => editing.value,
    isVideo: () => isVideo.value,
    imageEl: () => imageEl.value,
    syncTransform,
})
const devicePixelRatio = useDevicePixelRatio()

/** 取色模式：开启后把当前画面缓存到离屏画布，指针移动只读缓存。 */
const {
    on: probeOn,
    sample: probeSample,
    point: probePoint,
    toggle: toggleProbe,
    stop: stopProbe,
    onMove: onProbeMove,
    reset: resetProbe,
} = useViewerPixelProbe({ image: imageEl })

/**
 * 当前真正显示的媒体地址（只在切换资产时更新）。
 *
 * 父级刷新列表会给同一资产签发新的地址串，直接绑到 <img> 上会让图片反复重新解码、闪白。
 */
const { displayUrl, imageLoaded, showImage, onImageLoad } = useViewerDisplay({
    current: () => current.value,
    items: () => props.items,
    index: () => props.index,
    imageEl: () => imageEl.value,
    viewerDefaultZoom,
    devicePixelRatio,
    setScale,
    syncTransform,
    onAssetChanged: () => {
        resetProbe()
        resetTransform()
    },
    onRequestMore: () => emit('request-more'),
})

/** 幻灯片：固定 5 秒一张，手动翻页后重置节奏。 */
const {
    playing: slideshow,
    toggle: toggleSlideshow,
    restart: restartSlideshow,
} = useViewerSlideshow({ hasNext, step })

const { sync: syncFullscreen, toggle: toggleFullscreen } = useWindowFullscreen()

/** 编辑器实例：工具条「保存」与面板里的保存共用同一条路径。 */
const editorRef = ref<{ save: () => Promise<void> } | null>(null)

/**
 * 编辑会话与保存：未保存守卫、覆盖/另存/存入相册都在组合式内。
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
    showNotice: (text, ok) => actions.showNotice(text, ok),
    showImage,
    saveBytes: (request) => api.app.saveBytes(request),
    saveMediaAs: (request) => api.app.saveMediaAs(request),
})

/** 浮层交互：提示条、右键菜单、跳转、复制、AI 打标与恢复。 */
const actions = useViewerActions({
    current: () => current.value,
    index: () => props.index,
    totalCount: () => props.items.length,
    jumpTo: (index) => navigateTo(index),
    trash: () => props.trash === true,
    editing: () => editing.value,
    matchedPanels: () => matchedPanels.value,
    panels: { infoOpen, tagOpen, similarOpen, toggleInfo },
    copyImage: (url) => api.app.copyImage(url),
    openEditor,
    openSaveAs,
    requestClose: requestViewerClose,
    onRestore: (asset) => emit('restore', asset),
    onFavorite: (asset) => emit('favorite', asset),
    onRemove: (asset) => emit('remove', asset),
    onTagsChanged: () => emit('tags-changed'),
})
const {
    notice,
    contextMenu,
    menuItems,
    jumpOpen,
    jumpValue,
    openJump,
    confirmJump,
    aiTagging,
    runAiTag,
    onContextMenu,
    onMenuSelect,
    restoreCurrent,
    onStageClick,
    disposeActions,
} = actions

/** 键位帮助浮层。 */
const helpOpen = ref(false)

/** 切换资产：有未保存编辑时由组合式弹出确认。 */
const navigateTo = requestNavigate
/** 退出查看器：有未保存编辑时由组合式弹出确认。 */
function requestViewerClose(): void {
    requestClose()
}

/** 切换动图播放与暂停；非动图或环境不支持时播放器自己忽略。 */
function toggleAnimation(): void {
    playerEl.value?.togglePlayback()
}

/** 在 1x 与 2x 之间切换动图倍速。 */
function cycleAnimationSpeed(): void {
    playerEl.value?.cycleSpeed()
}

/**
 * A/B 对比：按住反斜杠临时查看相邻图，工具栏可切并排与叠加。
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

/** 工具条能力与舞台背景（AI 模型状态懒查询一次）。 */
const { taggerReady } = useModelStatus()
void ensureModelStatus()
const { chromeCapabilities, backdropStyle, panelLabel } = useViewerChrome({
    current: () => current.value,
    isVideo: () => isVideo.value,
    trash: () => props.trash === true,
    playerEl,
    taggerReady,
    devicePixelRatio,
    infoOpen,
    similarOpen,
})

/** WSAD 热区：叠加层点亮/淡出、图片原点、平移步进。 */
const {
    hotzoneActive,
    imageOrigin,
    hotzoneWidth,
    hotzoneHeight,
    flashHotzone,
    nudgeView,
    disposeHotzone,
} = useViewerHotzone({
    current: () => current.value,
    isVideo,
    imageLoaded,
    imageEl: () => imageEl.value,
    canvasEl,
    scale,
    rotation,
    panX,
    panY,
    setPan: surface.setPan,
    settings: () => keybindings.value.wsadHotzone,
    hotzone,
})

/** 编辑画布的落位：与当前图片同位置、同尺寸，切换时不会跳一下。 */
const editorFrame = useEditorFrame(imageEl, canvasEl, editorOpen)

/**
 * 切换到另一张资产。
 *
 * @param delta 相对偏移
 * @returns 无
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
        resetPinned()
        return
    }
    navigateTo(props.index + delta)
}

/**
 * 键盘路由：翻页、缩放、对比、视频与 WSAD 热区按键都交给组合式处理。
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
    disposeActions()
    disposeHotzone()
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
            <button
                v-if="!editing"
                type="button"
                class="viewer__edge viewer__edge--prev"
                :class="{ 'viewer__edge--disabled': !hasPrev }"
                :disabled="!hasPrev"
                :aria-label="t('viewer.prev')"
                @click="step(-1)"
            />
            <button
                v-if="!editing"
                type="button"
                class="viewer__edge viewer__edge--next"
                :class="{ 'viewer__edge--disabled': !hasNext }"
                :disabled="!hasNext"
                :aria-label="t('viewer.next')"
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

<style scoped src="./viewer-overlay.css"></style>
