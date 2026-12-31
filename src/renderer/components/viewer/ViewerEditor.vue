<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, watch } from 'vue'
import type { CropRotation } from '../../util/crop-geometry'
import { t } from '../../util/i18n'
import EditorExportPanel from './editor/EditorExportPanel.vue'
import EditorFrameStrip from './editor/EditorFrameStrip.vue'
import EditorLayerPanel from './editor/EditorLayerPanel.vue'
import EditorToolControls from './editor/EditorToolControls.vue'
import { useEditorCrop } from './editor/use-editor-crop'
import { useEditorDocument } from './editor/use-editor-document'
import { useEditorGeometry } from './editor/use-editor-geometry'
import { useEditorKeyboard } from './editor/use-editor-keyboard'
import { useEditorOutput } from './editor/use-editor-output'
import { useEditorPaint } from './editor/use-editor-paint'
import { HANDLES as handles } from './editor/use-editor-shared'
import type { EditorFormat } from './editor/use-editor-shared'
import { useEditorSource } from './editor/use-editor-source'
import { useEditorState } from './editor/use-editor-state'

/** 组件属性。 */
const props = withDefaults(
    defineProps<{
        /** 是否处于编辑模式 */
        open: boolean
        /** 原图地址 */
        src: string
        /** 舞台上的显示框：相对查看器画布的像素位置与尺寸 */
        frame: { x: number; y: number; width: number; height: number }
        /** 源图像素宽 */
        width?: number
        /** 源图像素高 */
        height?: number
        /** 原文件名 */
        filename?: string
        /** 进入编辑时的旋转角度，与查看器当前朝向保持一致 */
        initialRotation?: CropRotation
        /** 是否临时切回查看模式：编辑状态整体隐藏但保留 */
        suspended?: boolean
    }>(),
    { width: 0, height: 0, filename: '', initialRotation: 0, suspended: false },
)

/** 组件事件。 */
const emit = defineEmits<{
    /** 退出编辑模式 */
    close: []
    /** 导出编辑结果，由宿主接线保存 */
    export: [payload: { blob: Blob; width: number; height: number; format: EditorFormat }]
    /** 请求在编辑与查看模式之间切换 */
    'toggle-view': []
    /** 查看模式下用于替换原图的编辑预览（data URL） */
    preview: [url: string]
    /** 是否有未保存的内容改动 */
    dirty: [value: boolean]
    /** 请求退出编辑（由宿主决定是否弹确认） */
    exit: []
}>()

/** 编辑器状态。 */
const state = useEditorState()
const {
    image,
    frameImages,
    frameThumbs,
    natural,
    loading,
    loadFailed,
    shown,
    animated,
    framesLimited,
    oversized,
    rotation,
    flipH,
    flipV,
    aspect,
    crop,
    tool,
    brushColor,
    brushSize,
    mosaicSize,
    eraserMode,
    recentColors,
    pickMode,
    layers,
    frames,
    frameIndex,
    activeLayerId,
    layersOpen,
    format,
    quality,
    keepAlpha,
    gifMaxEdge,
    settingsOpen,
    exporting,
    gifProgress,
    failure,
    colorOpen,
    baseCanvas,
    strokeCanvas,
    stageRef,
    layerCanvases,
} = state

/** 舞台几何。 */
const geometry = useEditorGeometry({
    frame: () => props.frame,
    natural,
    rotation,
    flipH,
    flipV,
    crop,
    strokeCanvas,
})
const { displaySize, stageStyle, cropStyle } = geometry

/** 渲染桥：先声明回调，等绘制与导出 composable 就绪后再接线。 */
const bridge: {
    repaint: () => void
    scheduleMeasure: () => void
    cancelStroke: () => void
} = {
    repaint: () => {},
    scheduleMeasure: () => {},
    cancelStroke: () => {},
}

/** 图层、帧与撤销模型。 */
const documentModel = useEditorDocument({
    initialRotation: () => props.initialRotation,
    image,
    frameImages,
    frameThumbs,
    animated,
    framesLimited,
    rotation,
    flipH,
    flipV,
    aspect,
    crop,
    layers,
    frames,
    frameIndex,
    activeLayerId,
    layersOpen,
    layerCanvases,
    displaySize,
    repaint: () => bridge.repaint(),
    scheduleMeasure: () => bridge.scheduleMeasure(),
    cancelStroke: () => bridge.cancelStroke(),
})
const {
    currentFrame,
    currentImage,
    activeLayer,
    canUndo,
    canRedo,
    dirty,
    layerInk,
    commitStroke,
    undo,
    redo,
    resetModel,
    resetDocument,
    addLayer,
    removeLayer,
    moveLayer,
    toggleLayer,
    selectLayer,
    setActiveOpacity,
    setFrame,
} = documentModel

/** 画布绘制、笔迹与取色。 */
const paint = useEditorPaint({
    open: () => props.open,
    suspended: () => props.suspended,
    natural,
    image,
    rotation,
    flipH,
    flipV,
    crop,
    tool,
    brushColor,
    brushSize,
    mosaicSize,
    eraserMode,
    recentColors,
    pickMode,
    colorOpen,
    failure,
    layers,
    redoHistory: documentModel.redoHistory,
    baseCanvas,
    strokeCanvas,
    layerCanvases,
    displaySize,
    view: geometry.view,
    displayMatrix: geometry.displayMatrix,
    canvasPixels: geometry.canvasPixels,
    toDisplay: geometry.toDisplay,
    toSource: geometry.toSource,
    layerInk,
    currentFrame,
    currentImage,
    activeLayer,
    commitStroke,
    scheduleMeasure: () => bridge.scheduleMeasure(),
})
const {
    repaint,
    onColorChange,
    onPickColor,
    onCanvasPointerDown,
    onCanvasPointerMove,
    endStroke,
    cancelStroke,
    dispose: disposePaint,
} = paint

/** 裁剪、旋转与翻转。 */
const cropOps = useEditorCrop({
    tool,
    crop,
    aspect,
    rotation,
    flipH,
    flipV,
    displaySize,
    view: geometry.view,
    repaint: () => bridge.repaint(),
    scheduleMeasure: () => bridge.scheduleMeasure(),
})
const {
    chooseAspect,
    rotate,
    toggleFlipH,
    toggleFlipV,
    startCropDrag,
    stopCropDrag,
    dispose: disposeCrop,
} = cropOps

/** 原图与动图帧载入。 */
const source = useEditorSource({
    src: () => props.src,
    width: () => props.width,
    height: () => props.height,
    filename: () => props.filename,
    image,
    frameImages,
    frameThumbs,
    natural,
    loading,
    loadFailed,
    animated,
    framesLimited,
    frames,
    frameIndex,
    format,
    crop,
    displaySize,
    hasEdits: () => documentModel.history.value.length > 0,
    resetModel,
    repaint: () => bridge.repaint(),
    scheduleMeasure: () => bridge.scheduleMeasure(),
})

/** 导出设置、体积估算与保存。 */
const output = useEditorOutput({
    open: () => props.open,
    image,
    natural,
    crop,
    layers,
    frames,
    frameImages,
    rotation,
    flipH,
    flipV,
    format,
    quality,
    keepAlpha,
    gifMaxEdge,
    exporting,
    estimated: state.estimated,
    estimating: state.estimating,
    gifProgress,
    failure,
    currentImage,
    currentFrame,
    emitExport: (payload) => emit('export', payload),
    emitPreviewUrl: (url) => emit('preview', url),
})
const {
    estimatedText,
    save,
    scheduleMeasure,
    emitPreview,
    resetOutput,
    dispose: disposeOutput,
} = output

bridge.repaint = repaint
bridge.scheduleMeasure = scheduleMeasure
bridge.cancelStroke = cancelStroke

const { loadSource } = source

/**
 * 重置全部编辑：旋转、翻转、裁剪、笔迹、图层与输出设置。
 *
 * @returns 无
 */
function reset(): void {
    resetDocument()
    resetOutput()
}

/**
 * 退出编辑（保存中不响应）。
 *
 * @returns 无
 */
function requestClose(): void {
    if (exporting.value) {
        return
    }
    emit('exit')
}

/**
 * 请求在编辑与查看模式之间切换。
 *
 * @returns 无
 */
function requestToggleView(): void {
    colorOpen.value = false
    settingsOpen.value = false
    layersOpen.value = false
    pickMode.value = false
    emit('toggle-view')
}

/** 底栏提示：优先展示失败与进行中的状态。 */
const hintText = computed(() => {
    if (failure.value !== null) {
        return failure.value
    }
    if (exporting.value && format.value === 'gif') {
        return (
            t('editor.gifEncoding') +
            ' ' +
            String(gifProgress.value) +
            ' / ' +
            String(frames.value.length)
        )
    }
    if (pickMode.value) {
        return t('editor.pickingFromImage')
    }
    if (tool.value === 'eraser') {
        return t('editor.eraserHint')
    }
    if (tool.value === 'crop') {
        return t('editor.cropHint')
    }
    return t('editor.drawingHint')
})

useEditorKeyboard({
    open: () => props.open,
    suspended: () => props.suspended,
    requestToggleView,
    requestClose,
    emitToggleView: () => emit('toggle-view'),
    save,
    undo,
    redo,
    brushSize,
})

watch(
    () => props.open,
    (open) => {
        if (open) {
            shown.value = false
            rotation.value = props.initialRotation
            flipH.value = false
            flipV.value = false
            aspect.value = 'free'
            format.value = 'png'
            quality.value = 100
            keepAlpha.value = true
            gifMaxEdge.value = 768
            tool.value = 'brush'
            brushSize.value = 8
            mosaicSize.value = 24
            eraserMode.value = 'transparent'
            pickMode.value = false
            state.estimated.value = null
            failure.value = null
            gifProgress.value = 0
            loadSource()
            window.requestAnimationFrame(() => {
                shown.value = true
            })
        } else {
            disposeOutput()
            stopCropDrag()
            cancelStroke()
        }
    },
    { immediate: true },
)

watch(
    () => props.suspended,
    (suspended) => {
        if (suspended) {
            colorOpen.value = false
            settingsOpen.value = false
            layersOpen.value = false
            pickMode.value = false
            stopCropDrag()
            // 切回查看模式时把当前编辑结果上屏，宿主用它替换原图。
            emitPreview()
        }
    },
)

watch(dirty, (value) => emit('dirty', value), { immediate: true })

watch(
    () => props.src,
    () => {
        if (props.open) {
            loadSource()
        }
    },
)

/** 舞台尺寸观察。 */
let observer: ResizeObserver | null = null

watch(stageRef, (node) => {
    observer?.disconnect()
    observer = null
    if (!node || typeof ResizeObserver === 'undefined') {
        return
    }
    observer = new ResizeObserver(() => {
        repaint()
        scheduleMeasure()
    })
    observer.observe(node)
})

watch([rotation, flipH, flipV], () => {
    void nextTick(repaint)
})

watch([format, quality, keepAlpha, crop, gifMaxEdge], () => {
    scheduleMeasure()
})

// 宿主工具条的「保存」与面板里的「保存」走同一条路径。
defineExpose({ save })

onBeforeUnmount(() => {
    disposeCrop()
    disposeOutput()
    disposePaint()
    observer?.disconnect()
    observer = null
})
</script>

<template>
    <div
        class="editor"
        :class="{ 'editor--shown': shown, 'editor--suspended': props.suspended }"
        role="region"
        :aria-label="t('editor.mode')"
    >
        <!-- 编辑画布：贴在查看器图片的位置上，尺寸与朝向和进入时保持一致，切换没有位移。 -->
        <div
            ref="stageRef"
            class="editor__stage"
            :class="['editor__stage--' + tool, { 'editor__stage--pick': pickMode }]"
            :style="stageStyle"
        >
            <div class="editor__checker" aria-hidden="true" />
            <canvas ref="baseCanvas" class="editor__layer" />
            <canvas
                ref="strokeCanvas"
                class="editor__layer editor__layer--ink"
                @pointerdown="onCanvasPointerDown"
                @pointermove="onCanvasPointerMove"
                @pointerup="endStroke"
                @pointercancel="endStroke"
                @pointerleave="endStroke"
            />
            <div
                v-if="tool === 'crop' && !loading && !loadFailed && !oversized"
                class="editor__crop"
                :style="cropStyle"
                @pointerdown.stop="startCropDrag('move', null, $event)"
            >
                <span
                    v-for="handle in handles"
                    :key="handle"
                    class="editor__handle"
                    :class="'editor__handle--' + handle"
                    @pointerdown.stop="startCropDrag('resize', handle, $event)"
                />
            </div>
            <p v-if="loading" class="editor__notice">{{ t('common.loading') }}</p>
            <p v-else-if="loadFailed" class="editor__notice editor__notice--error" role="alert">
                {{ t('common.error') }}
            </p>
            <p v-else-if="oversized" class="editor__notice editor__notice--error" role="alert">
                {{ t('editor.tooLarge') }}
            </p>
        </div>

        <!-- 临时切回查看模式：只留一个返回编辑的入口，位置与大小保持不变。 -->
        <button
            v-if="props.suspended"
            type="button"
            class="editor__resume"
            @click="requestToggleView"
        >
            {{ t('editor.backToEdit') }}
            <span class="editor__kbd">Tab</span>
        </button>

        <!-- 底部编辑面板：深色玻璃浮层，帧条与图层面板都收在面板内部，向上生长。 -->
        <div class="editor__dock" role="toolbar" :aria-label="t('editor.mode')">
            <!-- 动图帧条 -->
            <EditorFrameStrip
                v-if="frames.length > 1"
                :frames="frames"
                :frame-index="frameIndex"
                :frame-thumbs="frameThumbs"
                :animated="animated"
                :frames-limited="framesLimited"
                @select="setFrame"
            />

            <!-- 图层面板 -->
            <EditorLayerPanel
                v-if="layersOpen"
                :layers="layers"
                :active-layer-id="activeLayerId"
                @add="addLayer"
                @remove="removeLayer"
                @move="moveLayer"
                @toggle="toggleLayer"
                @select="selectLayer"
                @opacity="setActiveOpacity"
            />

            <div class="editor__bar">
                <EditorToolControls
                    :tool="tool"
                    :brush-color="brushColor"
                    :recent-colors="recentColors"
                    :brush-size="brushSize"
                    :mosaic-size="mosaicSize"
                    :eraser-mode="eraserMode"
                    :aspect="aspect"
                    :color-open="colorOpen"
                    @update:tool="tool = $event"
                    @update:brush-size="brushSize = $event"
                    @update:mosaic-size="mosaicSize = $event"
                    @update:eraser-mode="eraserMode = $event"
                    @update:color-open="colorOpen = $event"
                    @color-change="onColorChange"
                    @pick-color="onPickColor"
                    @choose-aspect="chooseAspect"
                />

                <span class="editor__spacer" />

                <div class="editor__ops">
                    <button type="button" class="editor__ghost" :disabled="!canUndo" @click="undo">
                        {{ t('editor.undo') }}
                    </button>
                    <button type="button" class="editor__ghost" :disabled="!canRedo" @click="redo">
                        {{ t('editor.redo') }}
                    </button>
                    <span class="editor__divider" aria-hidden="true" />
                    <button
                        type="button"
                        class="editor__ghost editor__ghost--icon"
                        :aria-label="t('editor.rotate')"
                        :title="t('editor.rotate')"
                        @click="rotate"
                    >
                        <svg
                            viewBox="0 0 16 16"
                            width="16"
                            height="16"
                            fill="none"
                            stroke="currentColor"
                            stroke-width="1.4"
                            stroke-linecap="round"
                            stroke-linejoin="round"
                            aria-hidden="true"
                        >
                            <path d="M13 8a5 5 0 1 1-1.6-3.7" />
                            <path d="M13.5 2.5V6H10" />
                        </svg>
                    </button>
                    <button
                        type="button"
                        class="editor__ghost editor__ghost--icon"
                        :aria-label="t('editor.flipH')"
                        :title="t('editor.flipH')"
                        @click="toggleFlipH"
                    >
                        <svg
                            viewBox="0 0 16 16"
                            width="16"
                            height="16"
                            fill="none"
                            stroke="currentColor"
                            stroke-width="1.4"
                            stroke-linecap="round"
                            stroke-linejoin="round"
                            aria-hidden="true"
                        >
                            <path d="M8 1.5v13" stroke-dasharray="2 2" />
                            <path d="M6 3.5 1.5 8 6 12.5z" />
                            <path d="M10 3.5 14.5 8 10 12.5z" />
                        </svg>
                    </button>
                    <button
                        type="button"
                        class="editor__ghost editor__ghost--icon"
                        :aria-label="t('editor.flipV')"
                        :title="t('editor.flipV')"
                        @click="toggleFlipV"
                    >
                        <svg
                            viewBox="0 0 16 16"
                            width="16"
                            height="16"
                            fill="none"
                            stroke="currentColor"
                            stroke-width="1.4"
                            stroke-linecap="round"
                            stroke-linejoin="round"
                            aria-hidden="true"
                        >
                            <path d="M1.5 8h13" stroke-dasharray="2 2" />
                            <path d="M3.5 6 8 1.5 12.5 6z" />
                            <path d="M3.5 10 8 14.5 12.5 10z" />
                        </svg>
                    </button>
                    <button type="button" class="editor__ghost" @click="reset">
                        {{ t('editor.reset') }}
                    </button>
                </div>
            </div>

            <div class="editor__footer">
                <button
                    type="button"
                    class="editor__ghost editor__ghost--icon"
                    :class="{ 'editor__ghost--on': layersOpen }"
                    :aria-label="t('editor.layers')"
                    :title="t('editor.layers')"
                    :aria-expanded="layersOpen"
                    @click="layersOpen = !layersOpen"
                >
                    <svg
                        viewBox="0 0 16 16"
                        width="16"
                        height="16"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="1.4"
                        stroke-linecap="round"
                        stroke-linejoin="round"
                        aria-hidden="true"
                    >
                        <path d="M8 2 14 5 8 8 2 5z" />
                        <path d="M2 8l6 3 6-3" />
                        <path d="M2 11l6 3 6-3" />
                    </svg>
                </button>

                <span class="editor__chip">{{
                    t('editor.layerCount', { count: layers.length })
                }}</span>

                <p class="editor__hint" :class="{ 'editor__hint--error': failure !== null }">
                    {{ hintText }}
                </p>

                <span class="editor__estimate">
                    {{ t('editor.estimated') }}
                    <strong>{{ estimatedText }}</strong>
                </span>

                <EditorExportPanel
                    v-model:settings-open="settingsOpen"
                    v-model:format="format"
                    v-model:quality="quality"
                    v-model:keep-alpha="keepAlpha"
                    v-model:gif-max-edge="gifMaxEdge"
                    :frame-count="frames.length"
                />

                <span class="editor__divider" aria-hidden="true" />

                <button
                    type="button"
                    class="editor__action"
                    :title="t('editor.previewHint')"
                    @click="requestToggleView"
                >
                    {{ t('editor.preview') }}
                    <span class="editor__kbd">Tab</span>
                </button>
                <button type="button" class="editor__action" @click="requestClose">
                    {{ t('editor.exit') }}
                </button>
                <button
                    type="button"
                    class="editor__action editor__action--primary"
                    :disabled="loading || loadFailed || oversized || exporting"
                    @click="save"
                >
                    {{ exporting ? t('editor.saving') : t('common.save') }}
                </button>
            </div>
        </div>
    </div>
</template>

<style scoped src="./editor/editor-panel.css"></style>

<style scoped>
/* 编辑层铺满查看器画布，但只有画布与面板自己接收指针。 */
.editor {
    position: absolute;
    z-index: 6;
    inset: 0;
    opacity: 0;
    pointer-events: none;
    transition: opacity 180ms var(--px-ease-standard);
}

.editor--shown {
    opacity: 1;
}

/* 临时切回查看模式：编辑层整体隐去但保持挂载，位置与大小不会跳。 */
.editor--suspended .editor__stage,
.editor--suspended .editor__dock {
    opacity: 0;
    visibility: hidden;
    pointer-events: none;
}

/* 编辑画布：与查看器里的图片同位置、同尺寸，视觉上只是「换了承载层」。 */
.editor__stage {
    position: absolute;
    overflow: hidden;
    border-radius: var(--px-radius-12);
    background: var(--px-color-media-stage);
    box-shadow: var(--px-color-media-shadow-3);
    pointer-events: auto;
    transition:
        opacity 160ms var(--px-ease-standard),
        visibility 160ms var(--px-ease-standard);
}

.editor__stage--brush,
.editor__stage--mosaic,
.editor__stage--eraser {
    cursor: crosshair;
    touch-action: none;
}

.editor__stage--pick {
    cursor: copy;
}

/* 透明棋盘：擦成透明的区域与带透明通道的原图都能看出来。 */
.editor__checker {
    position: absolute;
    inset: 0;
    background-color: var(--px-color-media-stage);
    background-image: repeating-conic-gradient(
        color-mix(in srgb, var(--px-color-media-ink-1) 10%, transparent) 0% 25%,
        transparent 0% 50%
    );
    background-size: 16px 16px;
}

.editor__layer {
    position: absolute;
    inset: 0;
    display: block;
    width: 100%;
    height: 100%;
}

.editor__layer--ink {
    touch-action: none;
}

/* 裁剪框：半透明遮罩由外向内挖空，四角与四边各留一个手柄。 */
.editor__crop {
    position: absolute;
    border: 1px solid var(--px-color-brand);
    box-shadow: 0 0 0 9999px var(--px-color-media-veil);
    cursor: move;
}

.editor__handle {
    position: absolute;
    width: 12px;
    height: 12px;
    border: 1px solid var(--px-color-brand);
    border-radius: var(--px-radius-4);
    background: var(--px-color-media-ink-1);
}

.editor__handle--nw {
    top: -6px;
    left: -6px;
    cursor: nwse-resize;
}
.editor__handle--n {
    top: -6px;
    left: 50%;
    margin-left: -6px;
    cursor: ns-resize;
}
.editor__handle--ne {
    top: -6px;
    right: -6px;
    cursor: nesw-resize;
}
.editor__handle--e {
    top: 50%;
    right: -6px;
    margin-top: -6px;
    cursor: ew-resize;
}
.editor__handle--se {
    right: -6px;
    bottom: -6px;
    cursor: nwse-resize;
}
.editor__handle--s {
    bottom: -6px;
    left: 50%;
    margin-left: -6px;
    cursor: ns-resize;
}
.editor__handle--sw {
    bottom: -6px;
    left: -6px;
    cursor: nesw-resize;
}
.editor__handle--w {
    top: 50%;
    left: -6px;
    margin-top: -6px;
    cursor: ew-resize;
}

.editor__notice {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    margin: 0;
    color: var(--px-color-media-ink-2);
    font-size: var(--px-font-size-14);
    line-height: 20px;
}

.editor__notice--error {
    color: var(--px-color-danger-fg);
}

/* 返回编辑：查看模式下唯一保留的编辑入口。 */
.editor__resume {
    position: absolute;
    z-index: 8;
    top: var(--px-space-16);
    left: 50%;
    display: inline-flex;
    height: var(--px-control-h-sm);
    align-items: center;
    gap: var(--px-space-8);
    padding: 0 var(--px-space-16);
    border: 1px solid var(--px-color-media-line-strong);
    border-radius: var(--px-radius-full);
    background: var(--px-color-media-panel-strong);
    color: var(--px-color-media-ink-1);
    font-family: inherit;
    font-size: var(--px-font-size-12);
    line-height: 18px;
    cursor: pointer;
    transform: translateX(-50%);
    box-shadow: var(--px-color-media-shadow-3);
    backdrop-filter: blur(var(--px-media-blur-thick)) saturate(var(--px-media-saturate));
    -webkit-backdrop-filter: blur(var(--px-media-blur-thick)) saturate(var(--px-media-saturate));
    pointer-events: auto;
}

.editor__resume:hover {
    background: var(--px-color-media-fill-hover);
}

/* 底部编辑面板：与查看器胶囊同一材质的深色浮层，向上生长出帧条与图层面板。 */
.editor__dock {
    position: absolute;
    z-index: 7;
    bottom: var(--px-space-16);
    left: 50%;
    display: flex;
    max-height: calc(100% - var(--px-space-32));
    width: min(1080px, calc(100% - var(--px-space-32)));
    flex-direction: column;
    gap: var(--px-space-4);
    padding: var(--px-space-8) var(--px-space-12);
    border: 1px solid var(--px-color-media-line-strong);
    border-radius: var(--px-radius-24);
    background: var(--px-color-media-panel-strong);
    box-shadow:
        var(--px-color-media-shadow-3),
        inset 0 1px 0 var(--px-color-media-fill-soft);
    overflow-y: auto;
    transform: translate(-50%, 18px);
    opacity: 0;
    pointer-events: auto;
    transition:
        transform 280ms var(--px-ease-emphasized),
        opacity 200ms var(--px-ease-standard);
    backdrop-filter: blur(var(--px-media-blur-thick)) saturate(var(--px-media-saturate));
    -webkit-backdrop-filter: blur(var(--px-media-blur-thick)) saturate(var(--px-media-saturate));
}

.editor--shown .editor__dock {
    transform: translate(-50%, 0);
    opacity: 1;
}

.editor__bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--px-space-8);
    min-height: var(--px-control-h-sm);
}

/* 操作行与工具栏之间只用一条极淡的分隔线，避免面板里再切出「盒子」。 */
.editor__footer {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--px-space-8);
    padding-top: var(--px-space-8);
    border-top: 1px solid var(--px-color-media-line-subtle);
}

.editor__ops {
    display: inline-flex;
    flex: 0 0 auto;
    align-items: center;
    gap: var(--px-space-2);
}

.editor__spacer {
    flex: 1 1 auto;
}

/* 体积预测做成胶囊标签，数值用正文白突出。 */
.editor__estimate {
    display: inline-flex;
    flex: 0 0 auto;
    height: var(--px-space-24);
    align-items: center;
    gap: var(--px-space-4);
    padding: 0 var(--px-space-8);
    border-radius: var(--px-radius-full);
    background: var(--px-color-media-fill);
    color: var(--px-color-media-ink-2);
    font-size: var(--px-font-size-12);
    line-height: 18px;
    white-space: nowrap;
}

.editor__estimate strong {
    color: var(--px-color-media-ink-1);
    font-variant-numeric: tabular-nums;
    font-weight: var(--px-font-weight-medium);
}

.editor__chip {
    display: inline-flex;
    flex: 0 0 auto;
    height: var(--px-space-24);
    align-items: center;
    padding: 0 var(--px-space-8);
    border-radius: var(--px-radius-full);
    background: var(--px-color-media-fill);
    color: var(--px-color-media-ink-3);
    font-size: var(--px-font-size-12);
    line-height: 18px;
    white-space: nowrap;
}

.editor__hint {
    flex: 1 1 auto;
    min-width: 0;
    margin: 0;
    overflow: hidden;
    color: var(--px-color-media-ink-3);
    font-size: var(--px-font-size-12);
    line-height: 18px;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.editor__hint--error {
    color: var(--px-color-danger-fg);
}

/* 键帽：提示 Tab 可以直接切换模式。 */
.editor__kbd {
    padding: 0 var(--px-space-4);
    border: 1px solid var(--px-color-media-line-strong);
    border-radius: var(--px-radius-4);
    color: var(--px-color-media-ink-3);
    font-family: inherit;
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-normal);
}

/* 主操作：查看模式为描边胶囊，保存为品牌色实心胶囊。 */
.editor__action {
    display: inline-flex;
    height: var(--px-control-h-sm);
    align-items: center;
    gap: var(--px-space-4);
    padding: 0 var(--px-space-16);
    border: 1px solid var(--px-color-media-line-strong);
    border-radius: var(--px-radius-full);
    background: transparent;
    color: var(--px-color-media-ink-1);
    font-family: inherit;
    font-size: var(--px-font-size-12);
    font-weight: var(--px-font-weight-medium);
    line-height: 1;
    white-space: nowrap;
    cursor: pointer;
    transition:
        background var(--px-motion-fast) var(--px-ease-standard),
        border-color var(--px-motion-fast) var(--px-ease-standard),
        opacity var(--px-motion-fast) var(--px-ease-standard);
}

.editor__action:hover:not(:disabled) {
    background: var(--px-color-media-fill-hover);
}

.editor__action--primary {
    border-color: transparent;
    background: var(--px-color-brand);
    color: var(--px-color-text-on-accent);
}

.editor__action--primary:hover:not(:disabled) {
    background: color-mix(in srgb, var(--px-color-brand) 84%, var(--px-color-media-ink-1));
}

.editor__action:disabled {
    opacity: 0.45;
    cursor: default;
}

/* 键盘焦点：深色面板上用品牌色描边环，避免默认 outline 在媒体层不可见。 */
.editor__action:focus-visible,
.editor__resume:focus-visible {
    outline: none;
    box-shadow: var(--px-focus-ring);
}

@media (prefers-reduced-motion: reduce) {
    .editor__dock,
    .editor__stage,
    .editor {
        transition: none;
    }
}

@media (max-width: 839px) {
    .editor__dock {
        width: calc(100% - var(--px-space-16));
        padding: var(--px-space-8);
        border-radius: var(--px-radius-20);
    }

    /* 窄屏优先保住工具与操作，说明文字让位。 */
    .editor__hint {
        display: none;
    }
}

@media (max-width: 599px) {
    .editor__estimate,
    .editor__chip {
        display: none;
    }

    .editor__action {
        padding: 0 var(--px-space-12);
    }
}
</style>
