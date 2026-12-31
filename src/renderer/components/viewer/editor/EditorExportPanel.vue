<script setup lang="ts">
import { computed } from 'vue'
import PxPopover from '../../../design-system/components/PxPopover.vue'
import PxSelect from '../../../design-system/components/PxSelect.vue'
import PxSlider from '../../../design-system/components/PxSlider.vue'
import PxSwitch from '../../../design-system/components/PxSwitch.vue'
import { t } from '../../../util/i18n'
import { GIF_EDGES } from './use-editor-shared'
import type { EditorFormat } from './use-editor-shared'

const props = defineProps<{
    /** 输出设置浮层是否展开 */
    settingsOpen: boolean
    /** 输出格式 */
    format: EditorFormat
    /** 输出质量 */
    quality: number
    /** 是否保留透明 */
    keepAlpha: boolean
    /** GIF 最大边长 */
    gifMaxEdge: number
    /** 帧数 */
    frameCount: number
}>()

const emit = defineEmits<{
    /** 输出设置浮层开关 */
    'update:settingsOpen': [value: boolean]
    /** 修改输出格式 */
    'update:format': [value: EditorFormat]
    /** 修改输出质量 */
    'update:quality': [value: number]
    /** 修改透明保留 */
    'update:keepAlpha': [value: boolean]
    /** 修改 GIF 最大边长 */
    'update:gifMaxEdge': [value: number]
}>()

/** 输出设置浮层的双向绑定。 */
const settingsOpenModel = computed<boolean>({
    get: () => props.settingsOpen,
    set: (value) => emit('update:settingsOpen', value),
})

/** 输出格式的双向绑定。 */
const formatModel = computed<EditorFormat>({
    get: () => props.format,
    set: (value) => emit('update:format', value),
})

/** 输出质量的双向绑定。 */
const qualityModel = computed<number>({
    get: () => props.quality,
    set: (value) => emit('update:quality', value),
})

/** 透明保留的双向绑定。 */
const keepAlphaModel = computed<boolean>({
    get: () => props.keepAlpha,
    set: (value) => emit('update:keepAlpha', value),
})

/** 输出格式选项；只有动图才提供 GIF。 */
const formatOptions = computed<{ value: EditorFormat; label: string }[]>(() => {
    const options: { value: EditorFormat; label: string }[] = [
        { value: 'png', label: t('export.format.png') },
        { value: 'jpeg', label: t('export.format.jpeg') },
        { value: 'webp', label: t('export.format.webp') },
    ]
    if (props.frameCount > 1) {
        options.push({ value: 'gif', label: t('export.format.gif') })
    }
    return options
})

/** GIF 边长选项。 */
const gifEdgeOptions = computed<{ value: string; label: string }[]>(() =>
    GIF_EDGES.map((edge) => ({ value: String(edge), label: String(edge) + ' px' })),
)

/** PNG 无损，质量滑块不生效；GIF 也没有质量参数。 */
const qualityDisabled = computed(() => props.format === 'png' || props.format === 'gif')
/** JPEG 没有可保留的连续透明通道。 */
const alphaDisabled = computed(() => props.format === 'jpeg')

/**
 * 切换输出格式。
 *
 * @param value 下拉值
 * @returns 无
 */
function onFormatChange(value: string): void {
    if (value === 'png' || value === 'jpeg' || value === 'webp' || value === 'gif') {
        formatModel.value = value
    }
}
</script>

<template>
    <div class="editor__export">
        <PxPopover v-model:open="settingsOpenModel" placement="topRight" tone="media">
            <template #trigger>
                <button
                    type="button"
                    class="editor__ghost editor__ghost--icon"
                    :class="{ 'editor__ghost--on': settingsOpen }"
                    :aria-label="t('editor.output')"
                    :aria-expanded="settingsOpen"
                    :title="t('editor.output')"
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
                        <circle cx="8" cy="8" r="2.2" />
                        <path
                            d="M8 1.6v1.6M8 12.8v1.6M1.6 8h1.6M12.8 8h1.6M3.5 3.5l1.1 1.1M11.4 11.4l1.1 1.1M12.5 3.5l-1.1 1.1M4.6 11.4l-1.1 1.1"
                        />
                    </svg>
                </button>
            </template>
            <div class="editor__output">
                <span class="editor__label">{{ t('editor.format') }}</span>
                <PxSelect
                    :model-value="format"
                    :options="formatOptions"
                    :max-width="200"
                    @update:model-value="onFormatChange"
                />
                <label class="editor__output-row">
                    <span class="editor__label">{{ t('editor.quality') }}</span>
                    <em class="editor__value">{{ quality }}</em>
                </label>
                <PxSlider v-model="qualityModel" :min="1" :max="100" :disabled="qualityDisabled" />
                <label class="editor__output-row">
                    <span class="editor__label">{{ t('editor.keepAlpha') }}</span>
                    <PxSwitch v-model="keepAlphaModel" :disabled="alphaDisabled" />
                </label>
                <p class="editor__note">{{ t('editor.keepAlphaHint') }}</p>
                <template v-if="format === 'gif'">
                    <label class="editor__output-row">
                        <span class="editor__label">{{ t('editor.gifSize') }}</span>
                    </label>
                    <PxSelect
                        :model-value="String(gifMaxEdge)"
                        :options="gifEdgeOptions"
                        :max-width="200"
                        @update:model-value="
                            (value: string) => emit('update:gifMaxEdge', Number(value))
                        "
                    />
                    <p class="editor__note">
                        {{ t('editor.gifHint', { count: frameCount }) }}
                    </p>
                </template>
            </div>
        </PxPopover>
    </div>
</template>

<style scoped src="./editor-panel.css"></style>

<style scoped>
.editor__export {
    display: contents;
}

/* 输出设置浮层：与底栏同色，宽 248。 */
.editor__output {
    display: flex;
    width: 248px;
    flex-direction: column;
    gap: var(--px-space-8);
}

.editor__output-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--px-space-8);
}

.editor__value {
    color: var(--px-color-media-ink-1);
    font-size: var(--px-font-size-12);
    line-height: 18px;
    font-style: normal;
    font-variant-numeric: tabular-nums;
}

.editor__note {
    margin: 0;
    color: var(--px-color-media-ink-3);
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-normal);
}
</style>
