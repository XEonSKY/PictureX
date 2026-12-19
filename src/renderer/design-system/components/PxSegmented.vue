<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { createTypeaheadState, isTypeaheadKey, resolveTypeahead } from '../typeahead'
import PxIcon from './PxIcon.vue'
import type { PxSegmentedItem } from './types'

/** 组件属性。 */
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

/** 容器，用于测量滑块。 */
const root = ref<HTMLElement | null>(null)

/** 当前选中项下标；非法值回退到第一项。 */
const activeIndex = computed<number>(() => {
    const index = props.items.findIndex((item) => item.value === props.modelValue)
    return index >= 0 ? index : 0
})

/** 滑块位移：按项数等分整格平移。 */
const thumbStyle = computed<Record<string, string>>(() => {
    const count = Math.max(1, props.items.length)
    return {
        width: `calc((100% - 4px) / ${String(count)})`,
        transform: `translateX(${String(activeIndex.value * 100)}%)`,
    }
})

/** 键盘当前聚焦下标；与选中项分开，方向键在项之间移动。 */
const focusIndex = ref(activeIndex.value)
/** 首字跳转的连打缓冲。 */
const typeahead = createTypeaheadState()

watch(activeIndex, (value) => {
    focusIndex.value = value
})

/**
 * 选中目标项并同步焦点。
 *
 * @param index 目标下标
 * @returns 无
 */
function selectIndex(index: number): void {
    const item = props.items[index]
    if (!item || item.disabled) {
        return
    }
    focusIndex.value = index
    if (item.value !== props.modelValue) {
        emit('update:modelValue', item.value)
    }
    void nextTick(() => {
        const button = root.value?.querySelectorAll<HTMLElement>('[role="tab"]')[index]
        button?.focus()
    })
}

/**
 * 把焦点移到目标选项，不改变选中值。
 *
 * @param index 目标下标
 * @returns 无
 */
function focusIndexAt(index: number): void {
    focusIndex.value = index
    void nextTick(() => {
        root.value?.querySelectorAll<HTMLElement>('[role="tab"]')[index]?.focus()
    })
}

/**
 * 方向键 / Home / End 移动并立即选中；首字跳转只移动焦点。
 *
 * @param event 键盘事件
 * @returns 无
 */
function onKeydown(event: KeyboardEvent): void {
    const count = props.items.length
    if (count === 0) {
        return
    }
    if (isTypeaheadKey(event)) {
        const index = resolveTypeahead(
            props.items.map((item) => item.label ?? item.ariaLabel ?? ''),
            event.key,
            typeahead,
            Date.now(),
            {
                from: focusIndex.value,
                disabled: props.items.map((item) => item.disabled === true),
            },
        )
        if (index >= 0) {
            event.preventDefault()
            focusIndexAt(index)
        }
        return
    }
    let next: number | null = null
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
        next = (focusIndex.value + 1) % count
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
        next = (focusIndex.value - 1 + count) % count
    } else if (event.key === 'Home') {
        next = 0
    } else if (event.key === 'End') {
        next = count - 1
    }
    if (next === null) {
        return
    }
    event.preventDefault()
    selectIndex(next)
}
</script>

<template>
    <div
        ref="root"
        class="px-segmented"
        :class="`px-segmented--${props.size}`"
        role="tablist"
        :aria-label="props.label"
        @keydown="onKeydown"
    >
        <span class="px-segmented__thumb" :style="thumbStyle" aria-hidden="true" />
        <button
            v-for="(item, index) in props.items"
            :key="item.value"
            type="button"
            role="tab"
            class="px-segmented__item"
            :class="{ 'px-segmented__item--active': item.value === props.modelValue }"
            :aria-selected="item.value === props.modelValue"
            :aria-label="item.ariaLabel ?? item.label"
            :title="item.ariaLabel ?? item.label"
            :tabindex="index === activeIndex ? 0 : -1"
            :disabled="item.disabled === true"
            @click="selectIndex(index)"
        >
            <PxIcon v-if="item.icon" :name="item.icon as never" :size="14" />
            <span v-if="item.label" class="px-segmented__label">{{ item.label }}</span>
        </button>
    </div>
</template>

<style scoped>
.px-segmented {
    position: relative;
    display: inline-flex;
    max-width: 100%;
    height: var(--px-control-h-md);
    box-sizing: border-box;
    flex: 0 0 auto;
    align-items: stretch;
    padding: 2px;
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-12);
    background: var(--px-color-bg-2);
}

.px-segmented--sm {
    height: var(--px-control-h-sm);
}

.px-segmented__thumb {
    position: absolute;
    top: 2px;
    left: 2px;
    height: calc(100% - 4px);
    box-sizing: border-box;
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-8);
    background: var(--px-color-bg-1);
    transition: transform var(--px-motion-base) var(--px-ease-emphasized);
    pointer-events: none;
}

.px-segmented__item {
    position: relative;
    display: inline-flex;
    min-width: 0;
    flex: 1 1 0;
    align-items: center;
    justify-content: center;
    gap: var(--px-space-4);
    padding-inline: var(--px-space-8);
    border: 0;
    background: transparent;
    color: var(--px-color-text-3);
    cursor: pointer;
    font: inherit;
    font-size: var(--px-font-size-14);
    transition: color var(--px-motion-fast) var(--px-ease-standard);
}

.px-segmented__item:hover {
    color: var(--px-color-text-1);
}

.px-segmented__item--active {
    color: var(--px-color-brand);
}

.px-segmented__item:disabled {
    opacity: 0.5;
}

.px-segmented__item:focus-visible {
    border-radius: var(--px-radius-8);
    outline: 2px solid var(--px-color-brand);
    outline-offset: -1px;
}

.px-segmented__label {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

@media (prefers-reduced-motion: reduce) {
    .px-segmented__thumb {
        transition: none;
    }
}
</style>
