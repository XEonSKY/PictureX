<script setup lang="ts">
import { computed } from 'vue'
import PxPopover from '../../../design-system/components/PxPopover.vue'
import PxSlider from '../../../design-system/components/PxSlider.vue'
import { mosaicSizeRange } from '../../../util/editor-core'
import type { CropAspect } from '../../../util/crop-geometry'
import type { EraserMode } from '../../../util/editor-core'
import { t } from '../../../util/i18n'
import ViewerColorField from '../ViewerColorField.vue'
import { MAX_BRUSH, MIN_BRUSH } from './use-editor-shared'
import type { EditorToolId } from './use-editor-shared'

const props = defineProps<{
    /** 当前工具 */
    tool: EditorToolId
    /** 画笔颜色 */
    brushColor: string
    /** 最近使用颜色 */
    recentColors: string[]
    /** 画笔粗细 */
    brushSize: number
    /** 马赛克颗粒大小 */
    mosaicSize: number
    /** 橡皮擦除方式 */
    eraserMode: EraserMode
    /** 裁剪比例 */
    aspect: CropAspect
    /** 取色浮层是否展开 */
    colorOpen: boolean
}>()

const emit = defineEmits<{
    /** 切换工具 */
    'update:tool': [value: EditorToolId]
    /** 修改画笔粗细 */
    'update:brushSize': [value: number]
    /** 修改马赛克颗粒大小 */
    'update:mosaicSize': [value: number]
    /** 修改橡皮擦除方式 */
    'update:eraserMode': [value: EraserMode]
    /** 取色浮层开关 */
    'update:colorOpen': [value: boolean]
    /** 提交画笔颜色 */
    'color-change': [value: string]
    /** 请求取色 */
    'pick-color': [mode: 'screen' | 'image']
    /** 切换裁剪比例 */
    'choose-aspect': [value: CropAspect]
}>()

/** 工具分段控件选项。 */
const toolOptions = computed<{ value: EditorToolId; label: string }[]>(() => [
    { value: 'brush', label: t('editor.brush') },
    { value: 'mosaic', label: t('editor.mosaic') },
    { value: 'eraser', label: t('editor.eraser') },
    { value: 'crop', label: t('editor.crop') },
])

/** 橡皮擦除方式选项。 */
const eraserOptions = computed<{ value: EraserMode; label: string }[]>(() => [
    { value: 'transparent', label: t('editor.eraserTransparent') },
    { value: 'white', label: t('editor.eraserWhite') },
])

/** 比例下拉。 */
const aspectOptions = computed<{ value: CropAspect; label: string }[]>(() => [
    { value: 'free', label: t('editor.aspect.free') },
    { value: 'original', label: t('editor.aspect.original') },
    { value: 'square', label: t('editor.aspect.square') },
    { value: 'fourThree', label: t('editor.aspect.fourThree') },
    { value: 'sixteenNine', label: t('editor.aspect.sixteenNine') },
])

/** 取色浮层的双向绑定。 */
const colorOpenModel = computed<boolean>({
    get: () => props.colorOpen,
    set: (value) => emit('update:colorOpen', value),
})

/** 画笔粗细的双向绑定。 */
const brushSizeModel = computed<number>({
    get: () => props.brushSize,
    set: (value) => emit('update:brushSize', value),
})

/** 马赛克颗粒大小的双向绑定。 */
const mosaicSizeModel = computed<number>({
    get: () => props.mosaicSize,
    set: (value) => emit('update:mosaicSize', value),
})
</script>

<template>
    <div class="editor__toolset">
        <div class="editor__segment" role="group" :aria-label="t('editor.mode')">
            <button
                v-for="entry in toolOptions"
                :key="entry.value"
                type="button"
                class="editor__tool"
                :class="{ 'editor__tool--on': tool === entry.value }"
                :aria-pressed="tool === entry.value"
                @click="emit('update:tool', entry.value)"
            >
                {{ entry.label }}
            </button>
        </div>

        <span class="editor__divider" aria-hidden="true" />

        <PxPopover v-model:open="colorOpenModel" placement="topLeft" tone="media">
            <template #trigger>
                <button
                    type="button"
                    class="editor__color"
                    :class="{ 'editor__color--on': colorOpen }"
                    :aria-label="t('editor.color')"
                    :title="t('editor.color')"
                    :aria-expanded="colorOpen"
                >
                    <span class="editor__color-dot" :style="{ backgroundColor: brushColor }" />
                </button>
            </template>
            <ViewerColorField
                :model-value="brushColor"
                :recent="recentColors"
                @update:model-value="(value: string) => emit('color-change', value)"
                @pick="(mode: 'screen' | 'image') => emit('pick-color', mode)"
            />
        </PxPopover>

        <label v-if="tool !== 'crop'" class="editor__size">
            <span class="editor__label">{{ t('editor.size') }}</span>
            <PxSlider v-model="brushSizeModel" :min="MIN_BRUSH" :max="MAX_BRUSH" />
            <em class="editor__size-value">{{ brushSize }}</em>
        </label>

        <div
            v-if="tool === 'eraser'"
            class="editor__segment editor__segment--quiet"
            role="group"
            :aria-label="t('editor.eraserMode')"
        >
            <button
                v-for="entry in eraserOptions"
                :key="entry.value"
                type="button"
                class="editor__tool"
                :class="{ 'editor__tool--on': eraserMode === entry.value }"
                :aria-pressed="eraserMode === entry.value"
                @click="emit('update:eraserMode', entry.value)"
            >
                {{ entry.label }}
            </button>
        </div>

        <label v-else-if="tool === 'mosaic'" class="editor__size">
            <span class="editor__label">{{ t('editor.mosaicSize') }}</span>
            <PxSlider
                v-model="mosaicSizeModel"
                :min="mosaicSizeRange.min"
                :max="mosaicSizeRange.max"
            />
            <em class="editor__size-value">{{ mosaicSize }}</em>
        </label>

        <div
            v-else-if="tool === 'crop'"
            class="editor__segment editor__segment--quiet"
            role="group"
            :aria-label="t('editor.aspect')"
        >
            <button
                v-for="option in aspectOptions"
                :key="option.value"
                type="button"
                class="editor__tool"
                :class="{ 'editor__tool--on': aspect === option.value }"
                :aria-pressed="aspect === option.value"
                @click="emit('choose-aspect', option.value)"
            >
                {{ option.label }}
            </button>
        </div>
    </div>
</template>

<style scoped src="./editor-panel.css"></style>

<style scoped>
.editor__toolset {
    display: contents;
}

/* 工具分段控件：一个胶囊里分四段，选中段直接压品牌色。 */
.editor__segment {
    display: inline-flex;
    flex: 0 0 auto;
    align-items: center;
    gap: var(--px-space-2);
    padding: var(--px-space-2);
    border-radius: var(--px-radius-full);
    background: var(--px-color-media-fill);
}

.editor__segment--quiet {
    gap: var(--px-space-4);
    padding: 0;
    background: transparent;
}

.editor__tool {
    height: var(--px-space-24);
    padding: 0 var(--px-space-12);
    border: 0;
    border-radius: var(--px-radius-full);
    background: transparent;
    color: var(--px-color-media-ink-2);
    font-family: inherit;
    font-size: var(--px-font-size-12);
    font-weight: var(--px-font-weight-medium);
    line-height: 1;
    white-space: nowrap;
    cursor: pointer;
    transition:
        background var(--px-motion-fast) var(--px-ease-standard),
        color var(--px-motion-fast) var(--px-ease-standard);
}

.editor__tool:hover {
    background: var(--px-color-media-fill-hover);
    color: var(--px-color-media-ink-1);
}

.editor__tool--on,
.editor__tool--on:hover {
    background: var(--px-color-brand);
    color: var(--px-color-text-on-accent);
}

/* 颜色按钮：一圈虚线描边 + 内部实色圆点，点开是完整取色器。 */
.editor__color {
    display: inline-flex;
    flex: 0 0 auto;
    width: var(--px-space-32);
    height: var(--px-space-24);
    align-items: center;
    justify-content: center;
    padding: 0;
    border: 0;
    border-radius: var(--px-radius-full);
    background: transparent;
    cursor: pointer;
}

.editor__color-dot {
    display: block;
    width: 18px;
    height: 18px;
    border: 1px dashed var(--px-color-media-line-strong);
    border-radius: 50%;
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--px-color-media-stage) 32%, transparent);
    transition: transform var(--px-motion-fast) var(--px-ease-standard);
}

.editor__color:hover .editor__color-dot {
    transform: scale(1.12);
}

.editor__color--on .editor__color-dot {
    box-shadow:
        0 0 0 2px var(--px-color-media-panel-strong),
        0 0 0 3px var(--px-color-brand);
}

/* 画笔粗细：标签 + 滑杆 + 数值，滑杆吃掉剩余宽度。 */
.editor__size {
    display: inline-flex;
    flex: 0 0 auto;
    width: 176px;
    align-items: center;
    gap: var(--px-space-8);
}

.editor__size .editor__label {
    white-space: nowrap;
}

.editor__size :deep(.ant-slider) {
    flex: 1;
    min-width: 0;
    margin: 0;
}

.editor__size-value {
    width: var(--px-space-24);
    color: var(--px-color-media-ink-1);
    font-size: var(--px-font-size-12);
    line-height: 18px;
    font-style: normal;
    font-variant-numeric: tabular-nums;
    text-align: end;
}

@media (max-width: 839px) {
    .editor__size {
        width: 132px;
    }

    .editor__size .editor__label {
        display: none;
    }
}
</style>
