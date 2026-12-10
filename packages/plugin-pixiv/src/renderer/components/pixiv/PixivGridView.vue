<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { PxFeedState, PxFeedTail, PxLoadBar } from '@xeonsky/app-ui'
import PixivWorkGrid from './PixivWorkGrid.vue'
import type { PixivCardItem } from './pixiv-card'
import type { AssetLayout } from '@picturex/renderer/lib/asset-layout'
import { usePixivBottomTrigger } from './use-pixiv-paging'

/**
 * Pixiv 列表视图。
 *
 * 五个列表面板（作品库 / 在线 / 关注 / 搜索 / 本地）此前各写一遍
 * 「滚动容器 + 加载进度 + 首屏四态 + 网格 + 列尾」；这里收成一份，
 * 面板只保留自己的工具条、批量条与数据来源，差异通过插槽与 props 表达。
 */
const props = withDefaults(
    defineProps<{
        /** 卡片数据 */
        items: PixivCardItem[]
        /** 当前布局 */
        layout: AssetLayout
        /** 是否显示多选 */
        selectable?: boolean
        /** 已选中的作品号 */
        selectedIds?: string[]
        /** 是否显示快捷收藏/下载 */
        quickActions?: boolean
        /** 快捷动作是否提供下载 */
        canDownload?: boolean
        /** 首屏加载中 */
        loading: boolean
        /** 失败文案 */
        error: string | null
        /** 追加页加载中 */
        loadingMore: boolean
        /** 还有下一页 */
        hasMore: boolean
        /** 是否有请求在途（顶部进度条） */
        busy: boolean
        /** 顶部进度条文案 */
        progressLabel: string
        /** 空态图标 */
        emptyIcon?: 'picture' | 'search' | 'star' | 'tag' | 'folder' | 'models' | 'tasks' | 'trash'
        /** 空态主文案 */
        emptyDescription: string
        /** 空态副文案 */
        emptyHint?: string
        /** 加载中文案 */
        loadingText: string
        /** 错误标题 */
        errorTitle: string
        /** 重试文案 */
        retryText: string
        /** 追加中文案 */
        loadingMoreText?: string
        /** 到底文案 */
        endText: string
        /** 自增即把列表滚回顶部（换排序/筛选后） */
        resetToken?: number
    }>(),
    {
        selectable: false,
        selectedIds: () => [],
        quickActions: false,
        canDownload: true,
        emptyIcon: 'picture',
        emptyHint: '',
        loadingMoreText: '',
        resetToken: 0,
    },
)

/** 组件事件。 */
const emit = defineEmits<{
    /** 打开作品 */
    open: [item: PixivCardItem]
    /** 切换选中 */
    'toggle-select': [item: PixivCardItem, shiftKey: boolean]
    /** 快捷收藏 */
    bookmark: [item: PixivCardItem]
    /** 快捷下载 */
    download: [item: PixivCardItem]
    /** 追加下一页 */
    'load-more': []
    /** 重试首屏 */
    retry: []
    /** 重试失败的追加页 */
    'retry-more': []
    /** Ctrl+A：全选已加载 */
    'select-all': []
    /** 列表失败：错误由空变非空时触发，宿主据此累计在线连续失败 */
    error: [message: string]
    /** 列表从失败中恢复：错误由非空变空时触发 */
    recovered: []
}>()

/** 滚动容器。 */
const scroller = ref<HTMLElement | null>(null)

/** 滚动容器当前滚动偏移，传给作品网格做虚拟窗口。 */
const scrollTop = ref(0)

/** 滚动容器可视区高度，传给作品网格做虚拟窗口。 */
const viewportHeight = ref(0)

/** 待执行的滚动帧。 */
let scrollFrame: number | null = null

/** 滚动容器的尺寸观察器。 */
let resizeObserver: ResizeObserver | null = null

/**
 * 测量滚动容器的滚动偏移与可视区高度。
 *
 * @returns 无
 */
function measure(): void {
    const node = scroller.value
    if (!node) {
        return
    }
    scrollTop.value = node.scrollTop
    viewportHeight.value = node.clientHeight
}

/**
 * 滚动事件入口：按动画帧节流后更新虚拟窗口，再检查触底加载。
 *
 * 触底判断仍用滚动容器的真实 scrollHeight，虚拟占位不会改变翻页阈值。
 *
 * @returns 无
 */
function onScroll(): void {
    if (scrollFrame !== null) {
        return
    }
    scrollFrame = requestAnimationFrame(() => {
        scrollFrame = null
        const node = scroller.value
        if (!node) {
            return
        }
        scrollTop.value = node.scrollTop
        bottom.onScroll()
    })
}

onMounted(() => {
    measure()
    if (typeof ResizeObserver !== 'function') {
        return
    }
    resizeObserver = new ResizeObserver(() => measure())
    if (scroller.value) {
        resizeObserver.observe(scroller.value)
    }
})

onBeforeUnmount(() => {
    resizeObserver?.disconnect()
    resizeObserver = null
    if (scrollFrame !== null) {
        cancelAnimationFrame(scrollFrame)
        scrollFrame = null
    }
})

/** 触底加载：由组件自己管理，面板不再持有滚动节点。 */
const bottom = usePixivBottomTrigger(
    scroller,
    () => props.hasMore && !props.loadingMore && !props.loading,
    () => emit('load-more'),
)

// 数据变化后再判一次：内容不足一屏时自动补到撑满视口。
// 换排序/筛选后回到顶部：滚动节点在组件内部，面板只需递增令牌。
watch(
    () => props.resetToken,
    () => {
        if (scroller.value) {
            scroller.value.scrollTop = 0
        }
        scrollTop.value = 0
    },
)

watch(
    () => props.items.length,
    () => {
        void nextTick(() => bottom.check())
    },
)

/** 首屏三态是否成立。 */
const firstLoadError = (): string | null => (props.items.length === 0 ? props.error : null)

// 失败与恢复各通知一次：面板只转发，页面据此统计在线连续失败并决定是否回落本地。
watch(
    () => props.error,
    (next, previous) => {
        if (next !== null && previous === null) {
            emit('error', next)
            return
        }
        if (next === null && previous !== null) {
            emit('recovered')
        }
    },
)

/**
 * 转发勾选事件并保留 Shift 状态。
 *
 * @param item 卡片
 * @param shiftKey 是否按住 Shift
 * @returns 无
 */
function onToggleSelect(item: PixivCardItem, shiftKey: boolean): void {
    emit('toggle-select', item, shiftKey)
}
</script>

<template>
    <section class="pixiv-grid-view">
        <slot name="toolbar" />
        <slot name="bulk" />
        <!-- 已有数据时失败只提示，不换掉整屏列表。 -->
        <p v-if="props.error && props.items.length > 0" class="pixiv-grid-view__alert" role="alert">
            {{ props.error }}
        </p>
        <div
            ref="scroller"
            v-px-scrollbar
            class="pixiv-grid-view__scroll"
            @scroll.passive="onScroll"
        >
            <PxLoadBar
                :active="props.busy"
                :failed="props.error !== null"
                :label="props.progressLabel"
            />
            <PxFeedState
                :loading="props.loading && props.items.length === 0 && !props.error"
                :error="firstLoadError()"
                :empty="props.items.length === 0 && !props.loading"
                :icon="props.emptyIcon"
                :loading-text="props.loadingText"
                :error-title="props.errorTitle"
                :retry-text="props.retryText"
                :empty-description="props.emptyDescription"
                :empty-hint="props.emptyHint"
                @retry="emit('retry')"
            >
                <template #empty-actions>
                    <slot name="empty-actions" />
                </template>
                <PixivWorkGrid
                    :items="props.items"
                    roving
                    :layout="props.layout"
                    virtual
                    :scroll-top="scrollTop"
                    :viewport-height="viewportHeight"
                    :scroll-element="scroller"
                    :selectable="props.selectable"
                    :selected-ids="props.selectedIds"
                    :quick-actions="props.quickActions"
                    :can-download="props.canDownload"
                    @select="emit('open', $event)"
                    @toggle-select="onToggleSelect"
                    @select-all="emit('select-all')"
                />
                <PxFeedTail
                    :has-items="props.items.length > 0"
                    :error="props.error"
                    :loading-more="props.loadingMore"
                    :has-more="props.hasMore"
                    :retry-text="props.retryText"
                    :loading-text="props.loadingMoreText"
                    :end-text="props.endText"
                    @retry="emit('retry-more')"
                />
            </PxFeedState>
        </div>
    </section>
</template>

<style scoped>
.pixiv-grid-view {
    display: flex;
    flex: 1;
    min-width: 0;
    min-height: 0;
    flex-direction: column;
    gap: var(--px-space-12);
}

.pixiv-grid-view__alert {
    margin: 0;
    padding: var(--px-space-8) var(--px-space-12);
    border-radius: var(--px-radius-8);
    background: color-mix(in srgb, var(--px-color-danger) 10%, transparent);
    color: var(--px-color-danger-fg);
    font-size: var(--px-font-size-12);
}

.pixiv-grid-view__scroll {
    position: relative;
    min-height: 0;
    flex: 1;
    /* 与作者/标签页一致：宿主占满整行，细滚动条贴页面右缘。 */
    margin-inline: calc(var(--px-page-gutter) * -1);
    padding-inline: var(--px-page-gutter);
    overflow-y: auto;
}
</style>
