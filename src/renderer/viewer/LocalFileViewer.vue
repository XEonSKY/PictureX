<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { OpenFileRequest } from '../contracts'
import { PxIcon } from '../design-system'
import { t } from '../util/i18n'
import { matchedPixivViewerPanels } from '../pixiv/module'
import { useStandaloneViewerWindow } from './viewer-window'
import { useEditorFrame } from '../util/use-editor-frame'
import type { CropRotation } from '../util/crop-geometry'
import { VIEWER_ZOOM_FACTOR } from '../util/viewer-zoom'
import { useViewerSurface } from '../util/viewer/surface'
import { viewerActionMatches } from '../util/viewer/keys'
import { usePreferences } from '../util/preferences'
import ViewerInfoPanel from '../components/ViewerInfoPanel.vue'
import ViewerTagPanel from '../components/ViewerTagPanel.vue'
import MediaFileInfoPanel from '../components/viewer/MediaFileInfoPanel.vue'
import ViewerEditor from '../components/viewer/ViewerEditor.vue'
import SaveAsDialog from '../components/viewer/SaveAsDialog.vue'
import VideoPlayer from '../components/VideoPlayer.vue'
import ViewerDropLayer from './ViewerDropLayer.vue'
import ViewerHelp from '../components/viewer/ViewerHelp.vue'
import PxContextMenu from '../components/PxContextMenu.vue'
import ViewerChrome from '../components/viewer/ViewerChrome.vue'
import ViewerShell from '../components/viewer/ViewerShell.vue'
import AnimatedImagePlayer from '../components/viewer/AnimatedImagePlayer.vue'
import { naturalWidthOf, naturalHeightOf } from '../util/viewer/media-size'
import ViewerWindowControls from '../components/ViewerWindowControls.vue'
import { describeIpcError } from '../util/ipc-error'
import { ensureModelStatus, useModelStatus } from '../util/model-status'
import { useLocalViewerMedia } from './use-local-viewer-media'
import { useLocalViewerLinked } from './use-local-viewer-linked'
import { useLocalViewerEdit } from './use-local-viewer-edit'
import { useLocalViewerChrome } from './use-local-viewer-chrome'
import { useLocalViewerCapabilities } from './use-local-viewer-capabilities'
import { useLocalViewerMenu } from './use-local-viewer-menu'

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

/** 渲染层共享偏好：键位表由设置页维护。 */
const { keybindings } = usePreferences()

/** 当前媒体、兄弟列表与显示地址。 */
const {
    media,
    isVideo,
    displayUrl,
    imageLoaded,
    siblingIndex,
    siblingCount,
    siblingLabel,
    backdropStyle,
    showImage,
    applyState,
    loadState,
    stepMedia,
    onDropped,
} = useLocalViewerMedia({ file: () => props.file })
/** 一次性提示的展示时长。 */
const noticeDurationMs = 2400
/** 一次性提示。 */
const notice = ref<string | null>(null)
let noticeTimer: ReturnType<typeof setTimeout> | null = null

/** 显示一次性提示。 */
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

/** 资产关联、收藏与 AI 打标。 */
const {
    linkedAsset,
    aiTagging,
    linkMedia,
    retryPendingLinks,
    runAiTag,
    toggleFavorite,
    removeLinked,
    resetFavorite,
    disposeLinked,
} = useLocalViewerLinked({
    media,
    isVideo,
    showNotice,
    onClose: () => emit('close'),
})

/** 编辑与另存为。 */
const {
    editorOpen,
    editorSuspended,
    editing,
    saveAsOpen,
    savingEdit,
    openEditor,
    onEditorExport,
    closeEditor,
    toggleEditorSuspended,
    openSaveAs,
    closeSaveAs,
    saveToPath,
    saveToAlbum,
} = useLocalViewerEdit({ media, isVideo, linkedAsset, showNotice })

/** 右侧抽屉当前展示的面板；扩展面板键为任意字符串。 */
const drawer = ref<string | null>(null)
/** 已关联资产可用的 Pixiv 扩展抽屉。 */
const matchedPanels = computed(() => {
    const asset = linkedAsset.value
    const item = media.value
    if (!asset || !item || item.kind === 'video') {
        return []
    }
    return matchedPixivViewerPanels({
        albumId: asset.albumId,
        seq: asset.seq,
        filename: item.name,
        kind: item.kind,
    })
})
/** 当前抽屉对应的扩展面板。 */
const activePanel = computed(
    () => matchedPanels.value.find((panel) => panel.key === drawer.value) ?? null,
)
/** 切换抽屉面板；再次点同一个按钮即收起。 */
function toggleDrawer(panel: string): void {
    drawer.value = drawer.value === panel ? null : panel
}

/** 全屏、顶部栏自动隐藏与抽屉空闲收起。 */
const {
    isFullscreen,
    syncFullscreen,
    toggleViewerFullscreen,
    chromeVisible,
    scheduleDrawerHide,
    onPointerActivity,
    onDrawerEnter,
    onDrawerLeave,
    disposeChrome,
} = useLocalViewerChrome({ drawer, editorOpen })

/** 是否运行在独立查看器窗口里：只有独占窗口时才能把工具条空白处当作拖动区。 */
const standalone = useStandaloneViewerWindow()

/** 动图播放器实例：解码后由它返回画布节点。 */
const playerEl = ref<InstanceType<typeof AnimatedImagePlayer> | null>(null)
/** 当前承载画面变换的节点；动图解码后是画布，其余情况是原生图片。 */
const imageEl = computed<HTMLElement | null>(() => playerEl.value?.image ?? null)
const stageEl = ref<HTMLElement | null>(null)
/** 视频播放器实例：独立窗口里也要把方向键等快捷键交给它。 */
const videoPlayer = ref<{ handleKey: (event: KeyboardEvent) => boolean } | null>(null)

/** 缩放/平移/旋转状态机；相册、独立文件与模块查看器共用一份实现。 */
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

/** 应用工具条输入框里键入的缩放百分比。 */
function onZoomPercent(percent: number): void {
    setScale(percent / 100)
}

/** 编辑画布的落位：与当前图片同位置、同尺寸。 */
const editorFrame = useEditorFrame(imageEl, stageEl, editorOpen)
/** 进入编辑时的朝向，与查看器当前的旋转保持一致。 */
const editorRotation = computed<CropRotation>(
    () => (((rotation.value % 360) + 360) % 360) as CropRotation,
)

/** 画面尺寸与时长，供详情面板展示。 */
const mediaInfo = ref({ width: 0, height: 0, durationMs: 0, previewUrl: null as string | null })
/** 视频实时统计；图片为 null。 */
const videoStats = ref<{
    decodedFrames: number
    droppedFrames: number
    bufferedAheadMs: number
    fps: number
} | null>(null)

/** 视频实时统计更新。 */
function onVideoStats(stats: {
    decodedFrames: number
    droppedFrames: number
    bufferedAheadMs: number
    fps: number
}): void {
    videoStats.value = stats
}

/** 图片解码完成：记录自然尺寸并显示。 */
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

/** 视频元数据就绪：记录分辨率与时长。 */
function onVideoMetadata(info: { width: number; height: number; durationMs: number }): void {
    mediaInfo.value = { ...mediaInfo.value, ...info }
}

/** 视频封面帧就绪：详情面板用它做预览与「提取封面」。 */
function onVideoFrame(url: string | null): void {
    mediaInfo.value = { ...mediaInfo.value, previewUrl: url }
}

/** 提取当前画面为封面并另存：视频取抓到的帧，图片取原图。 */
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

/** 工具条能力：按媒体类型、关联资产与窗口形态拼装。 */
const { taggerReady } = useModelStatus()
void ensureModelStatus()
const { chromeCapabilities } = useLocalViewerCapabilities({
    media,
    isVideo,
    playerEl,
    linkedAsset,
    standalone,
    taggerReady,
})

/** 右键菜单：复制、另存为与详情。 */
const { contextMenu, menuItems, onContextMenu, onMenuSelect } = useLocalViewerMenu({
    media,
    isVideo,
    drawer,
    openSaveAs,
    showNotice,
})

/** 切换动图播放与暂停；非动图或环境不支持时播放器自己忽略。 */
function toggleAnimation(): void {
    playerEl.value?.togglePlayback()
}

/** 在 1x 与 2x 之间切换动图倍速。 */
function cycleAnimationSpeed(): void {
    playerEl.value?.cycleSpeed()
}

/** 键盘快捷键：Esc 逐层关闭，R 旋转，F 全屏，Shift+F 收藏，Delete 移入回收站。 */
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
        // 分组 Esc：先收右键菜单，再收抽屉，最后才是关闭整个查看器（UI-11）。
        if (contextMenu.value !== null) {
            contextMenu.value = null
            return
        }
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
    // 翻页与缩放走用户键位表，和相册、模块查看器保持同一含义。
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
watch(
    () => media.value?.path,
    () => {
        resetTransform()
        resetFavorite()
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

/** 订阅句柄。 */
let unsubscribeMedia: (() => void) | undefined
/** 引擎状态订阅句柄。 */
let unsubscribeEngineState: (() => void) | undefined

onMounted(() => {
    unsubscribeEngineState = window.picturex.engine.onState((state) => {
        if (state === 'ready') {
            retryPendingLinks()
        }
    })
    // 独立窗口：把宿主页面的 #app 摘出布局。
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
    disposeLinked()
    unsubscribeMedia?.()
    unsubscribeMedia = undefined
    window.removeEventListener('keydown', onKeydown)
    window.removeEventListener('resize', syncFullscreen)
    window.removeEventListener('pointermove', onPointerActivity)
    disposeChrome()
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

<style scoped src="./local-file-viewer.css"></style>
