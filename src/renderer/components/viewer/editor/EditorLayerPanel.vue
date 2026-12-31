<script setup lang="ts">
import { computed } from 'vue'
import PxSlider from '../../../design-system/components/PxSlider.vue'
import { backgroundLayerId } from '../../../util/editor-core'
import type { EditorLayer } from '../../../util/editor-core'
import { t } from '../../../util/i18n'

const props = defineProps<{
    /** 图层列表，数组末尾是最上层 */
    layers: EditorLayer[]
    /** 当前图层标识 */
    activeLayerId: string
}>()

const emit = defineEmits<{
    /** 新建图层 */
    add: []
    /** 删除图层 */
    remove: [id: string]
    /** 调整图层顺序 */
    move: [id: string, delta: number]
    /** 切换图层可见性 */
    toggle: [id: string]
    /** 选中图层 */
    select: [id: string]
    /** 修改图层不透明度 */
    opacity: [value: number]
}>()

/** 图层按从上到下列出。 */
const orderedLayers = computed<EditorLayer[]>(() => props.layers.slice().reverse())

/** 当前图层。 */
const activeLayer = computed<EditorLayer | null>(
    () => props.layers.find((layer) => layer.id === props.activeLayerId) ?? null,
)

/**
 * 图层显示名称。
 *
 * @param layer 图层
 * @returns 名称
 */
function layerName(layer: EditorLayer): string {
    if (layer.id === backgroundLayerId) {
        return t('editor.layerBackground')
    }
    const index = props.layers.findIndex((item) => item.id === layer.id)
    return t('editor.layerLabel', { index: Math.max(1, index) })
}
</script>

<template>
    <div class="editor__tray editor__tray--layers" role="group" :aria-label="t('editor.layers')">
        <div class="editor__tray-head">
            <span class="editor__label">{{ t('editor.layers') }}</span>
            <span class="editor__count">{{
                t('editor.layerCount', { count: layers.length })
            }}</span>
            <span class="editor__count">{{ t('editor.layerHint') }}</span>
        </div>
        <div class="editor__layers">
            <div
                v-for="layer in orderedLayers"
                :key="layer.id"
                class="editor__layer-row"
                :class="{ 'editor__layer-row--on': layer.id === activeLayerId }"
            >
                <button
                    type="button"
                    class="editor__eye"
                    :class="{ 'editor__eye--off': !layer.visible }"
                    :aria-pressed="layer.visible"
                    :aria-label="layer.visible ? t('editor.layerHide') : t('editor.layerShow')"
                    :title="layer.visible ? t('editor.layerHide') : t('editor.layerShow')"
                    @click="emit('toggle', layer.id)"
                >
                    <svg
                        viewBox="0 0 16 16"
                        width="14"
                        height="14"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="1.3"
                        aria-hidden="true"
                    >
                        <path d="M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8Z" />
                        <circle cx="8" cy="8" r="1.9" />
                    </svg>
                </button>
                <button
                    type="button"
                    class="editor__layer-name"
                    :aria-pressed="layer.id === activeLayerId"
                    @click="emit('select', layer.id)"
                >
                    {{ layerName(layer) }}
                </button>
                <button
                    v-if="layer.id !== backgroundLayerId"
                    type="button"
                    class="editor__layer-remove"
                    :aria-label="t('editor.layerDelete')"
                    :title="t('editor.layerDelete')"
                    @click="emit('remove', layer.id)"
                >
                    <svg
                        viewBox="0 0 16 16"
                        width="12"
                        height="12"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="1.5"
                        stroke-linecap="round"
                        aria-hidden="true"
                    >
                        <path d="M4 4l8 8M12 4l-8 8" />
                    </svg>
                </button>
            </div>
            <button
                type="button"
                class="editor__layer-add"
                :aria-label="t('editor.layerAdd')"
                :title="t('editor.layerAdd')"
                @click="emit('add')"
            >
                <svg
                    viewBox="0 0 16 16"
                    width="14"
                    height="14"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="1.5"
                    stroke-linecap="round"
                    aria-hidden="true"
                >
                    <path d="M8 3v10M3 8h10" />
                </svg>
            </button>
            <div
                v-if="activeLayer && activeLayer.id !== backgroundLayerId"
                class="editor__layer-order"
            >
                <button
                    type="button"
                    class="editor__ghost editor__ghost--icon"
                    :disabled="layers.indexOf(activeLayer) >= layers.length - 1"
                    :aria-label="t('editor.layerUp')"
                    :title="t('editor.layerUp')"
                    @click="emit('move', activeLayer.id, 1)"
                >
                    <svg
                        viewBox="0 0 16 16"
                        width="14"
                        height="14"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="1.5"
                        stroke-linecap="round"
                        aria-hidden="true"
                    >
                        <path d="M8 12.5v-9M4 7.5 8 3.5l4 4" />
                    </svg>
                </button>
                <button
                    type="button"
                    class="editor__ghost editor__ghost--icon"
                    :disabled="layers.indexOf(activeLayer) <= 1"
                    :aria-label="t('editor.layerDown')"
                    :title="t('editor.layerDown')"
                    @click="emit('move', activeLayer.id, -1)"
                >
                    <svg
                        viewBox="0 0 16 16"
                        width="14"
                        height="14"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="1.5"
                        stroke-linecap="round"
                        aria-hidden="true"
                    >
                        <path d="M8 3.5v9M4 8.5 8 12.5l4-4" />
                    </svg>
                </button>
                <label class="editor__opacity">
                    <span class="editor__label">{{ t('editor.layerOpacity') }}</span>
                    <PxSlider
                        :model-value="Math.round(activeLayer.opacity * 100)"
                        :min="0"
                        :max="100"
                        @update:model-value="(value: number) => emit('opacity', value / 100)"
                    />
                </label>
            </div>
        </div>
    </div>
</template>

<style scoped src="./editor-panel.css"></style>

<style scoped>
.editor__layers {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--px-space-4);
}

/* 图层卡片：眼睛 + 名称 + 删除，选中态压品牌色描边。 */
.editor__layer-row {
    display: inline-flex;
    height: var(--px-space-24);
    align-items: center;
    gap: var(--px-space-2);
    padding: 0 var(--px-space-4) 0 var(--px-space-2);
    border: 1px solid var(--px-color-media-line-strong);
    border-radius: var(--px-radius-full);
    background: var(--px-color-media-fill);
}

.editor__layer-row--on {
    border-color: var(--px-color-brand);
    background: color-mix(in srgb, var(--px-color-brand) 22%, transparent);
}

.editor__eye {
    display: inline-flex;
    width: var(--px-space-24);
    height: var(--px-space-24);
    align-items: center;
    justify-content: center;
    padding: 0;
    border: 0;
    border-radius: 50%;
    background: transparent;
    color: var(--px-color-media-ink-2);
    cursor: pointer;
}

.editor__eye:hover {
    background: var(--px-color-media-fill-hover);
    color: var(--px-color-media-ink-1);
}

.editor__eye--off {
    color: var(--px-color-media-ink-3);
    opacity: 0.55;
}

.editor__layer-name {
    max-width: 128px;
    padding: 0 var(--px-space-2);
    border: 0;
    background: transparent;
    color: var(--px-color-media-ink-1);
    font-family: inherit;
    font-size: var(--px-font-size-12);
    line-height: 1;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    cursor: pointer;
}

.editor__layer-remove {
    display: inline-flex;
    width: var(--px-space-16);
    height: var(--px-space-16);
    align-items: center;
    justify-content: center;
    padding: 0;
    border: 0;
    border-radius: 50%;
    background: transparent;
    color: var(--px-color-media-ink-3);
    cursor: pointer;
}

.editor__layer-remove:hover {
    background: var(--px-color-media-fill-hover);
    color: var(--px-color-danger-fg);
}

.editor__layer-add {
    display: inline-flex;
    width: var(--px-space-24);
    height: var(--px-space-24);
    align-items: center;
    justify-content: center;
    padding: 0;
    border: 1px dashed var(--px-color-media-line-strong);
    border-radius: 50%;
    background: transparent;
    color: var(--px-color-media-ink-2);
    cursor: pointer;
}

.editor__layer-add:hover {
    border-color: var(--px-color-brand);
    color: var(--px-color-media-ink-1);
}

.editor__layer-order {
    display: inline-flex;
    align-items: center;
    gap: var(--px-space-2);
    margin-left: var(--px-space-4);
}

.editor__opacity {
    display: inline-flex;
    width: 148px;
    align-items: center;
    gap: var(--px-space-4);
}

.editor__opacity :deep(.ant-slider) {
    flex: 1;
    min-width: 0;
    margin: 0;
}

@media (max-width: 839px) {
    .editor__opacity {
        width: 112px;
    }
}
</style>
