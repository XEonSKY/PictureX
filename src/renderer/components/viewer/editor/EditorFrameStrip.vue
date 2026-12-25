<script setup lang="ts">
import type { EditorFrame } from '../../../util/editor-core'
import { t } from '../../../util/i18n'

defineProps<{
    /** 帧列表 */
    frames: EditorFrame[]
    /** 当前帧序号 */
    frameIndex: number
    /** 帧缩略图 */
    frameThumbs: string[]
    /** 是否为动图 */
    animated: boolean
    /** 帧数是否被截断 */
    framesLimited: boolean
}>()

const emit = defineEmits<{
    /** 选择帧 */
    select: [index: number]
}>()
</script>

<template>
    <div class="editor__tray editor__tray--frames" role="group" :aria-label="t('editor.frames')">
        <div class="editor__tray-head">
            <span class="editor__label">{{ t('editor.frames') }}</span>
            <span class="editor__count">
                {{ t('editor.frameLabel', { index: frameIndex + 1, total: frames.length }) }}
            </span>
            <span v-if="animated" class="editor__tag">{{ t('export.format.gif') }}</span>
            <span v-if="framesLimited" class="editor__count editor__count--warn">
                {{ t('editor.gifLimited', { count: frames.length }) }}
            </span>
        </div>
        <div class="editor__frames">
            <button
                v-for="(item, index) in frames"
                :key="item.id"
                type="button"
                class="editor__frame"
                :class="{ 'editor__frame--on': index === frameIndex }"
                :aria-pressed="index === frameIndex"
                :aria-label="t('editor.frameLabel', { index: index + 1, total: frames.length })"
                @click="emit('select', index)"
            >
                <img
                    v-if="frameThumbs[index]"
                    class="editor__frame-img"
                    :src="frameThumbs[index]"
                    alt=""
                    draggable="false"
                />
                <span class="editor__frame-index">{{ index + 1 }}</span>
            </button>
        </div>
    </div>
</template>

<style scoped src="./editor-panel.css"></style>

<style scoped>
.editor__frames {
    display: flex;
    gap: var(--px-space-4);
    overflow-x: auto;
    padding-bottom: var(--px-space-2);
    scrollbar-width: thin;
}

.editor__frame {
    position: relative;
    flex: 0 0 auto;
    width: 56px;
    height: 40px;
    padding: 0;
    border: 1px solid var(--px-color-media-line-strong);
    border-radius: var(--px-radius-8);
    background: var(--px-color-media-fill);
    overflow: hidden;
    cursor: pointer;
    transition:
        border-color var(--px-motion-fast) var(--px-ease-standard),
        box-shadow var(--px-motion-fast) var(--px-ease-standard);
}

.editor__frame:hover {
    border-color: var(--px-color-media-border-bright);
}

.editor__frame--on,
.editor__frame--on:hover {
    border-color: var(--px-color-brand);
    box-shadow: 0 0 0 1px var(--px-color-brand);
}

.editor__frame-img {
    display: block;
    width: 100%;
    height: 100%;
    object-fit: contain;
}

.editor__frame-index {
    position: absolute;
    right: var(--px-space-2);
    bottom: var(--px-space-2);
    min-width: var(--px-space-16);
    padding: 0 var(--px-space-2);
    border-radius: var(--px-radius-4);
    background: var(--px-color-media-veil-strong);
    color: var(--px-color-media-ink-1);
    font-size: var(--px-font-size-12);
    font-variant-numeric: tabular-nums;
    line-height: var(--px-line-height-normal);
    text-align: center;
}
</style>
