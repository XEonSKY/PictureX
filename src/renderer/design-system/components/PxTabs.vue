<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { createTypeaheadState, isTypeaheadKey, resolveTypeahead } from '../typeahead'
import PxIcon from './PxIcon.vue'
import type { PxTabItem } from './types'

/** 组件属性。 */
const props = withDefaults(
    defineProps<{
        /** 页签列表 */
        items: readonly PxTabItem[]
        /** 当前页签 */
        modelValue: string
        /** 页签组的无障碍名称 */
        label: string
        /** 外观：下划线页签，或薄底容器里的胶囊页签 */
        variant?: 'line' | 'pill'
        /**
         * 页签与面板的 id 前缀。
         *
         * 给出时页签会带 `aria-controls`，宿主面板用 `role="tabpanel"` +
         * `aria-labelledby="${idPrefix}-tab-${value}"` 与之配对；不给出则不产生
         * 悬空的 ARIA 引用。
         */
        idPrefix?: string
    }>(),
    { variant: 'line', idPrefix: '' },
)

/**
 * 计算页签元素的稳定 id。
 *
 * @param value 页签值
 * @returns 元素 id；未配置前缀时返回 undefined
 */
function tabId(value: string): string | undefined {
    return props.idPrefix.length === 0 ? undefined : `${props.idPrefix}-tab-${value}`
}

/**
 * 计算对应面板的稳定 id。
 *
 * @param value 页签值
 * @returns 面板 id；未配置前缀时返回 undefined
 */
function panelId(value: string): string | undefined {
    return props.idPrefix.length === 0 ? undefined : `${props.idPrefix}-panel-${value}`
}

const emit = defineEmits<{
    /** 页签变化 */
    'update:modelValue': [value: string]
}>()

/** 页签容器，用于测量指示条。 */
const root = ref<HTMLElement | null>(null)
/** 指示条的偏移与宽度。 */
const offset = ref(0)
const width = ref(0)
/** 键盘焦点下标。 */
const focusIndex = ref(0)
/** 首字跳转的连打缓冲。 */
const typeahead = createTypeaheadState()
let observer: ResizeObserver | null = null

/** 当前页签下标；非法值回退到第一项。 */
const activeIndex = computed<number>(() => {
    const index = props.items.findIndex((item) => item.value === props.modelValue)
    return index >= 0 ? index : 0
})

watch(activeIndex, (value) => {
    focusIndex.value = value
})

/**
 * 把指示条对齐到当前页签。
 *
 * @returns 无
 */
function measure(): void {
    const container = root.value
    if (!container) {
        return
    }
    const current = container.querySelector<HTMLElement>('.px-tabs__item--active')
    if (!current) {
        width.value = 0
        return
    }
    offset.value = current.offsetLeft
    width.value = current.offsetWidth
}

watch(
    () => [props.modelValue, props.items.map((item) => item.label).join('|')] as const,
    () => {
        void nextTick(measure)
    },
)

onMounted(() => {
    void nextTick(measure)
    if (typeof ResizeObserver !== 'undefined' && root.value) {
        observer = new ResizeObserver(() => {
            measure()
        })
        observer.observe(root.value)
    }
})

onBeforeUnmount(() => {
    observer?.disconnect()
    observer = null
})

/** 指示条样式。 */
const indicatorStyle = computed<Record<string, string>>(() => ({
    transform: `translateX(${String(offset.value)}px)`,
    width: `${String(width.value)}px`,
    opacity: width.value > 0 ? '1' : '0',
}))

/**
 * 选中目标页签并同步焦点。
 *
 * @param index 目标下标
 * @returns 无
 */
function selectIndex(index: number): void {
    const item = props.items[index]
    if (!item) {
        return
    }
    focusIndex.value = index
    if (item.value !== props.modelValue) {
        emit('update:modelValue', item.value)
    }
    void nextTick(() => {
        root.value?.querySelectorAll<HTMLElement>('[role="tab"]')[index]?.focus()
    })
}

/**
 * 把焦点移到目标页签，不改变当前选中值。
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
 * 方向键 / Home / End / 首字跳转在页签之间移动。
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
            props.items.map((item) => item.label),
            event.key,
            typeahead,
            Date.now(),
            { from: focusIndex.value },
        )
        if (index >= 0) {
            event.preventDefault()
            focusIndexAt(index)
        }
        return
    }
    let next: number | null = null
    if (event.key === 'ArrowRight') {
        next = (focusIndex.value + 1) % count
    } else if (event.key === 'ArrowLeft') {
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
        class="px-tabs"
        :class="{ 'px-tabs--pill': props.variant === 'pill' }"
        role="tablist"
        aria-orientation="horizontal"
        :aria-label="props.label"
        @keydown="onKeydown"
    >
        <button
            v-for="(item, index) in props.items"
            :key="item.value"
            type="button"
            role="tab"
            :id="tabId(item.value)"
            :aria-controls="panelId(item.value)"
            class="px-tabs__item"
            :class="{ 'px-tabs__item--active': item.value === props.modelValue }"
            :aria-selected="item.value === props.modelValue"
            :tabindex="index === activeIndex ? 0 : -1"
            @click="selectIndex(index)"
        >
            <PxIcon v-if="item.icon" class="px-tabs__icon" :name="item.icon as never" :size="16" />
            <span class="px-tabs__label">{{ item.label }}</span>
            <span v-if="item.badge" class="px-tabs__badge">{{ item.badge }}</span>
        </button>
        <span class="px-tabs__indicator" :style="indicatorStyle" aria-hidden="true" />
    </div>
</template>

<style scoped>
.px-tabs {
    position: relative;
    display: flex;
    align-items: stretch;
    gap: var(--px-space-16);
    overflow-x: auto;
    border-bottom: 1px solid var(--px-color-border-subtle);
    scrollbar-width: none;
}

.px-tabs::-webkit-scrollbar {
    display: none;
}

.px-tabs__item {
    position: relative;
    display: inline-flex;
    height: var(--px-control-h-md);
    align-items: center;
    gap: var(--px-space-8);
    padding: 0;
    border: 0;
    background: transparent;
    color: var(--px-color-text-3);
    cursor: pointer;
    font: inherit;
    font-size: var(--px-font-size-14);
    line-height: 20px;
    transition: color var(--px-motion-fast) var(--px-ease-standard);
}

.px-tabs__icon {
    flex: 0 0 auto;
}

.px-tabs__item:hover {
    color: var(--px-color-text-1);
}

.px-tabs__item--active {
    color: var(--px-color-text-1);
    font-weight: var(--px-font-weight-medium);
}

.px-tabs__item:focus-visible {
    border-radius: var(--px-radius-4);
    outline: 2px solid var(--px-color-brand);
    outline-offset: 2px;
}

.px-tabs__badge {
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: 18px;
    font-variant-numeric: tabular-nums;
    font-weight: var(--px-font-weight-regular);
}

.px-tabs__indicator {
    position: absolute;
    bottom: -1px;
    left: 0;
    height: 2px;
    border-radius: var(--px-radius-full);
    background: var(--px-color-brand);
    transition:
        transform var(--px-motion-base) var(--px-ease-emphasized),
        width var(--px-motion-base) var(--px-ease-emphasized);
    pointer-events: none;
}

@media (prefers-reduced-motion: reduce) {
    .px-tabs__indicator {
        transition: none;
    }
}

/* 胶囊页签：薄底容器 + 选中项实心胶囊，用于相册与全局图库的二级导航。 */
.px-tabs--pill {
    gap: var(--px-space-4);
    padding: var(--px-space-4);
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-full);
    background: var(--px-color-bg-2);
}

.px-tabs--pill .px-tabs__item {
    height: var(--px-control-h-sm);
    padding: 0 var(--px-space-12);
    border: 1px solid transparent;
    border-radius: var(--px-radius-full);
    color: var(--px-color-text-2);
    transition:
        background var(--px-motion-fast) var(--px-ease-standard),
        border-color var(--px-motion-fast) var(--px-ease-standard),
        color var(--px-motion-fast) var(--px-ease-standard);
}

.px-tabs--pill .px-tabs__item:hover {
    background: color-mix(in srgb, var(--px-color-text-1) 6%, transparent);
    color: var(--px-color-text-1);
}

.px-tabs--pill .px-tabs__item--active,
.px-tabs--pill .px-tabs__item--active:hover {
    border-color: var(--px-color-border-subtle);
    background: var(--px-color-bg-1);
    color: var(--px-color-brand);
}

.px-tabs--pill .px-tabs__indicator {
    display: none;
}

/* 窄屏：胶囊页签项保持最小点击宽度，文字居中，避免图标与短标签挤成一点。 */
@media (max-width: 599px) {
    .px-tabs--pill .px-tabs__item {
        min-width: 72px;
        justify-content: center;
        text-align: center;
    }
}
</style>
