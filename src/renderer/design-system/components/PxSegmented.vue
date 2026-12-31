<script setup lang="ts">
import { computed, h } from 'vue'
import Segmented from 'antdv-next/dist/segmented/index'
import PxIcon from './PxIcon.vue'
import type { PxSegmentedItem } from './types'

/**
 * 分段控件：基于 AntdvNext Segmented 的薄包装。
 *
 * 只负责把设计系统的 items / modelValue / size / label 映射到 AntdvNext，
 * 外观通过下方深色作用域样式与 --px-* Token 定制，不再自研选中滑块与键盘导航。
 */
const props = withDefaults(
    defineProps<{
        /** 选项列表 */
        items: readonly PxSegmentedItem[]
        /** 当前选中值 */
        modelValue: string
        /** 控件组的无障碍名称 */
        label: string
        /** 尺寸：md 用于页头，sm 用于工具栏 */
        size?: 'sm' | 'md'
    }>(),
    { size: 'md' },
)

const emit = defineEmits<{
    /** 选中值变化 */
    'update:modelValue': [value: string]
}>()

/** 映射为 AntdvNext Segmented 的选项数组：图标用 PxIcon 节点承载。 */
const options = computed(() =>
    props.items.map((item) => {
        const iconOnly =
            item.icon !== undefined && item.label === undefined && item.ariaLabel !== undefined
        return {
            value: item.value,
            // 纯图标项用视觉隐藏文本提供无障碍名称，避免把 ariaLabel 直接渲染成可见文字。
            label: iconOnly
                ? h('span', { class: 'px-sr-only' }, item.ariaLabel)
                : (item.label ?? item.ariaLabel ?? item.value),
            ...(item.icon
                ? { icon: h(PxIcon, { name: item.icon as never, size: 14 as const }) }
                : {}),
            ...(item.disabled === true ? { disabled: true } : {}),
            ...(item.ariaLabel ? { tooltip: item.ariaLabel } : {}),
        }
    }),
)

/**
 * 同步选中值：只接受字符串值，且与当前值不同才派发。
 *
 * @param value AntdvNext 回调值
 * @returns 无
 */
function onUpdateValue(value: unknown): void {
    if (typeof value === 'string' && value !== props.modelValue) {
        emit('update:modelValue', value)
    }
}
</script>

<template>
    <Segmented
        class="px-segmented"
        :class="`px-segmented--${props.size}`"
        :value="props.modelValue"
        :options="options"
        :size="props.size === 'sm' ? 'small' : 'middle'"
        :aria-label="props.label"
        @update:value="onUpdateValue"
    />
</template>

<style scoped>
/* 容器：沿用设计系统的胶囊底板与两档高度，其余交给 AntdvNext Segmented。 */
.px-segmented.ant-segmented {
    display: inline-flex;
    max-width: 100%;
    height: var(--px-control-h-md);
    flex: 0 0 auto;
    align-items: center;
    padding: 2px;
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-12);
    background: var(--px-color-bg-2);
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-14);
    line-height: 20px;
}

.px-segmented--sm.ant-segmented {
    height: var(--px-control-h-sm);
    border-radius: var(--px-radius-10);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

.px-segmented :deep(.ant-segmented-group) {
    height: 100%;
    gap: 2px;
}

.px-segmented :deep(.ant-segmented-item) {
    display: inline-flex;
    min-width: 0;
    align-items: center;
    color: var(--px-color-text-3);
    border-radius: var(--px-radius-8);
    transition: color var(--px-motion-fast) var(--px-ease-standard);
}

.px-segmented :deep(.ant-segmented-item:hover:not(.ant-segmented-item-selected)) {
    color: var(--px-color-text-1);
}

.px-segmented :deep(.ant-segmented-item-selected) {
    background: var(--px-color-bg-1);
    color: var(--px-color-brand);
    box-shadow: none;
}

.px-segmented :deep(.ant-segmented-thumb) {
    border-radius: var(--px-radius-8);
    background: var(--px-color-bg-1);
    box-shadow: none;
}

.px-segmented :deep(.ant-segmented-item-label) {
    display: inline-flex;
    height: 100%;
    min-height: 0;
    align-items: center;
    justify-content: center;
    gap: var(--px-space-4);
    padding-inline: var(--px-space-8);
    line-height: 1;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.px-segmented :deep(.ant-segmented-item-disabled) {
    opacity: 0.5;
}

.px-segmented :deep(.ant-segmented-item:focus-visible) {
    outline: 2px solid var(--px-color-brand);
    outline-offset: -1px;
}

@media (prefers-reduced-motion: reduce) {
    .px-segmented :deep(.ant-segmented-item),
    .px-segmented :deep(.ant-segmented-thumb) {
        transition: none;
    }
}
</style>
