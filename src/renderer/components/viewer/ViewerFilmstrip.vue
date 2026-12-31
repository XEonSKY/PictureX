<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import scrollIntoView from 'scroll-into-view-if-needed'
import type { AssetSummary } from '../../contracts'
import { thumbMediumSize } from '../../contracts/thumbnail-sizes'
import { pickThumbUrl } from '../../util/thumbnail-lod'

/** 当前项两侧各渲染多少个缩略图；长序列只渲染窗口内的项。 */
const WINDOW_HALF = 24

/**
 * 查看器底部缩略图条。
 *
 * 只渲染当前项附近的固定窗口，长序列不会一次性创建上千个节点；
 * 点击任意缩略图跳到该张，当前项自动滚到中间。
 */
const props = defineProps<{
    /** 当前资产列表 */
    items: AssetSummary[]
    /** 当前下标 */
    index: number
    /** 列表的无障碍名称 */
    label?: string
}>()

const emit = defineEmits<{
    /** 跳到指定下标 */
    select: [index: number]
}>()

const stripRef = ref<HTMLElement | null>(null)

/** 窗口内的条目与它们在列表里的真实下标。 */
const windowItems = computed(() => {
    const start = Math.max(0, props.index - WINDOW_HALF)
    const end = Math.min(props.items.length, props.index + WINDOW_HALF + 1)
    return props.items.slice(start, end).map((item, offset) => ({ item, index: start + offset }))
})

/** 取缩略图：优先 540 中图，缺失时按引擎回退规则取可用档位。 */
function thumbOf(item: AssetSummary): string | null {
    return pickThumbUrl(item, thumbMediumSize) ?? item.thumbUrl ?? null
}

/** 把当前项滚到可视化区域中间。 */
async function centerCurrent(): Promise<void> {
    await nextTick()
    const strip = stripRef.value
    const active = strip?.querySelector<HTMLElement>('[data-active="true"]')
    if (active) {
        // 只滚最近的容器：查看器自身还有抽屉等嵌套滚动区。
        scrollIntoView(active, { scrollMode: 'if-needed', block: 'nearest', inline: 'center' })
    }
}

watch(
    () => [props.index, props.items.length],
    () => {
        void centerCurrent()
    },
    { immediate: true },
)
</script>

<template>
    <div ref="stripRef" class="filmstrip" role="listbox" :aria-label="props.label">
        <button
            v-for="entry in windowItems"
            :key="entry.item.id"
            type="button"
            class="filmstrip__item"
            :class="{ 'filmstrip__item--active': entry.index === props.index }"
            :data-active="entry.index === props.index ? 'true' : 'false'"
            role="option"
            :aria-selected="entry.index === props.index"
            :aria-label="entry.item.filename"
            @click="emit('select', entry.index)"
        >
            <img
                v-if="thumbOf(entry.item)"
                class="filmstrip__image"
                :src="thumbOf(entry.item) ?? undefined"
                alt=""
                loading="lazy"
                decoding="async"
                draggable="false"
            />
        </button>
    </div>
</template>

<style scoped>
.filmstrip {
    display: flex;
    max-width: min(960px, calc(100vw - 2 * var(--px-space-24)));
    align-items: center;
    gap: var(--px-space-4);
    padding: var(--px-space-4) var(--px-space-8);
    border: 1px solid var(--px-color-media-line);
    border-radius: var(--px-radius-full);
    background: var(--px-color-media-panel-soft);
    overflow-x: auto;
    scrollbar-width: none;
    backdrop-filter: blur(var(--px-material-base-blur));
}

.filmstrip::-webkit-scrollbar {
    display: none;
}

.filmstrip__item {
    flex: 0 0 auto;
    width: 44px;
    height: 44px;
    padding: 0;
    border: 1px solid transparent;
    border-radius: var(--px-radius-8);
    background: var(--px-color-media-fill);
    cursor: pointer;
    opacity: 0.62;
}

.filmstrip__item--active {
    border-color: var(--px-color-media-ink-1);
    opacity: 1;
}

.filmstrip__item:focus-visible {
    outline: 2px solid var(--px-color-text-on-accent);
    outline-offset: 2px;
}

.filmstrip__image {
    display: block;
    width: 100%;
    height: 100%;
    border-radius: inherit;
    object-fit: cover;
}
</style>
