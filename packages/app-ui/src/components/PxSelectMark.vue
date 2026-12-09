<script setup lang="ts">
import PxIcon from './PxIcon.vue'

/**
 * 圆形勾选标记：图片瓦片与作品卡共用。
 *
 * 与表单里的 `PxCheckbox` 分开：图片上的勾选是「选中这张」的操作按钮，
 * 需要一个高对比的圆形底与对勾，而不是方形表单控件。
 */
const props = withDefaults(
    defineProps<{
        /** 是否已选中 */
        selected: boolean
        /** 无障碍名称：由调用方给出「选中 / 取消选中」 */
        label: string
        /** 尺寸档位 */
        size?: 'sm' | 'md'
    }>(),
    { size: 'md' },
)

const emit = defineEmits<{
    /** 点击勾选，携带原始事件（用于 Shift 连选） */
    toggle: [event: MouseEvent]
}>()
</script>

<template>
    <button
        type="button"
        class="px-select-mark"
        :class="[`px-select-mark--${props.size}`, { 'px-select-mark--checked': props.selected }]"
        role="checkbox"
        :aria-checked="props.selected"
        :aria-label="props.label"
        @click.stop="emit('toggle', $event)"
    >
        <PxIcon v-if="props.selected" name="check" :size="14" />
    </button>
</template>

<style scoped>
.px-select-mark {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    box-sizing: border-box;
    border: 1px solid var(--px-color-media-ink-1);
    border-radius: var(--px-radius-full);
    background: var(--px-color-media-veil);
    color: var(--px-color-text-on-accent);
    cursor: pointer;
    transition:
        background var(--px-motion-fast) var(--px-ease-standard),
        border-color var(--px-motion-fast) var(--px-ease-standard),
        opacity var(--px-motion-fast) var(--px-ease-standard);
}

.px-select-mark--sm {
    width: 20px;
    height: 20px;
}

.px-select-mark--md {
    width: 24px;
    height: 24px;
}

.px-select-mark--checked {
    border-color: var(--px-color-brand);
    background: var(--px-color-brand);
}

.px-select-mark:focus-visible {
    outline: 2px solid var(--px-color-text-on-accent);
    outline-offset: 2px;
}
</style>
