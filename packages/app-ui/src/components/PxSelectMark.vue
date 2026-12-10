<script setup lang="ts">
import PxIcon from './PxIcon.vue'

/**
 * 圆角方形勾选标记：图片瓦片与作品卡共用。
 *
 * 未选中时使用主题色半透明平面底，与卡片融为一体；
 * 选中后才填充品牌色，保证对勾在任意图片上都能读清。
 */
const props = withDefaults(
    defineProps<{
        /** 是否已选中 */
        selected: boolean
        /** 无障碍名称：由调用方给出「选中 / 取消选中」 */
        label: string
        /** 尺寸档位；列表行使用 xs（视觉 16px，热区 28px） */
        size?: 'xs' | 'sm' | 'md'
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
        <PxIcon v-if="props.selected" name="check" :size="props.size === 'xs' ? 12 : 14" />
    </button>
</template>

<style scoped>
.px-select-mark {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    box-sizing: border-box;
    border: 1px solid color-mix(in srgb, var(--px-color-border) 72%, transparent);
    border-radius: var(--px-radius-4);
    background: color-mix(in srgb, var(--px-color-bg-1) 76%, transparent);
    color: var(--px-color-text-2);
    cursor: pointer;
    transition:
        background var(--px-motion-fast) var(--px-ease-standard),
        border-color var(--px-motion-fast) var(--px-ease-standard),
        opacity var(--px-motion-fast) var(--px-ease-standard);
}

.px-select-mark--xs {
    position: relative;
    width: 16px;
    height: 16px;
}

/* 视觉尺寸保持 16px，点击热区向四周各扩 6px，达到 28px 的最小可点尺寸。 */
.px-select-mark--xs::after {
    position: absolute;
    content: '';
    inset: -6px;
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
    color: var(--px-color-text-on-accent);
}

.px-select-mark:focus-visible {
    outline: 2px solid var(--px-color-text-on-accent);
    outline-offset: 2px;
}
</style>
