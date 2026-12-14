<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { PxSelect, PxToolbar } from '@xeonsky/app-ui'
import AssetViewSwitch from '@picturex/renderer/components/AssetViewSwitch.vue'
import PixivGridView from './PixivGridView.vue'
import PixivBulkBar from './PixivBulkBar.vue'
import { usePixivSelection } from '../../lib/pixiv-selection'
import { queueItemFromWork, useViewerQueue } from '../../lib/pixiv-viewer'
import type { PixivWorkOpenRequest } from '../../lib/pixiv-viewer'
import { cardFromWork, type PixivCardItem } from './pixiv-card'
import { useAssetLayout, type AssetLayout } from '@picturex/renderer/lib/asset-layout'
import type { PixivWorkSort } from '../../api/pixiv'
import { usePixivWorksData } from '../../lib/pixiv-data'
import { t } from '@picturex/renderer/lib/i18n'
import { describeIpcError } from '@picturex/renderer/lib/ipc-error'

/**
 * 本地作品库列表。
 *
 * 只读本地数据：排序、三种布局都在这层完成；关键词搜索由顶栏的搜索入口统一负责，
 * 面板不再自带第二个搜索框。滚动到底按游标连续补页，
 * 计数用接口返回的完整总数，而不是已加载条数。
 */
const props = defineProps<{
    /** 外部刷新信号，递增即重新读取第一页 */
    revision: number
}>()

/** 组件事件。 */
const emit = defineEmits<{
    /** 点击作品卡：带上当前可见队列与点击项下标 */
    select: [request: PixivWorkOpenRequest]
    /** 批量下载所选作品 */
    download: [illustIds: string[]]
    /** 一次性反馈文案 */
    notice: [text: string]
    /** 完整总数变化 */
    total: [count: number]
    /** 首屏已出结果（成功、空结果或失败），宿主可据此延后加载侧栏聚合 */
    ready: []
}>()

/** 已选中的作品号：多选服务批量收藏与下载，点卡片主体始终直接看图。 */
/** 收藏写入中。 */
const bookmarking = ref(false)
/** 排序字段。 */
const sort = ref<PixivWorkSort>('updated')
/** 排序方向。 */
const direction = ref<'asc' | 'desc'>('desc')
/** 滚动容器。 */
/** 自增即让列表回到顶部。 */
const resetToken = ref(0)
/** 三个布局共用同一偏好，与图库、相册保持一致。 */
const layout = useAssetLayout()

/** 列表数据：分页、错误文案与刷新信号都在数据层。 */
const {
    items,
    total,
    nextCursor,
    loading,
    loadingMore,
    error,
    reload: reloadData,
    loadMore,
    bookmark,
    seek,
} = usePixivWorksData({
    revision: () => props.revision,
    sort: () => sort.value,
    direction: () => direction.value,
    onReset: () => clear(),
    onReload: () => {
        startIndex.value = 0
        resetToken.value += 1
    },
    onLoaded: () => emit('ready'),
})

/** 卡片数据。 */
const cards = computed<PixivCardItem[]>(() => items.value.map(cardFromWork))

/** 当前窗口在完整列表中的起始下标。 */
const startIndex = ref(0)

/** 进度条是否在途：首屏与翻页都算。 */
const busy = computed<boolean>(() => loading.value || loadingMore.value)

/** 已选数量。 */
/** 选中状态：与相册共用同一份区间算法，支持 Shift 连选。 */
const { selected, toggleSelect, selectAll, clear } = usePixivSelection(() => items.value)

const selectedCount = computed<number>(() => selected.value.length)

/**
 * 接收列表统一选择集：列表布局由共享行负责选择，网格/瀑布流仍走卡片勾选。
 *
 * @param ids 选中的作品号
 * @returns 无
 */
function onSelectionChange(ids: string[]): void {
    selected.value = ids
}

/**
 * 清空选择。
 *
 * @returns 无
 */
function clearSelection(): void {
    clear()
}

/**
 * 批量收藏或取消收藏。
 *
 * @param bookmarked 目标状态
 * @returns 无
 */
async function bookmarkSelected(bookmarked: boolean): Promise<void> {
    if (selected.value.length === 0 || bookmarking.value) {
        return
    }
    bookmarking.value = true
    try {
        const result = await bookmark([...selected.value], bookmarked)
        emit(
            'notice',
            result.failed.length === 0
                ? t(bookmarked ? 'pixiv.bulk.bookmarkDone' : 'pixiv.bulk.unbookmarkDone', {
                      count: result.bookmarked.length,
                  })
                : t('pixiv.bulk.bookmarkPartial', {
                      count: result.bookmarked.length,
                      failed: result.failed.length,
                  }),
        )
    } catch (caught) {
        emit('notice', describeIpcError(caught, t('pixiv.bulk.failed')))
    } finally {
        bookmarking.value = false
    }
}

/** 排序字段选项。 */
const sortOptions = computed<{ label: string; value: string }[]>(() => [
    { label: t('pixiv.sort.updated'), value: 'updated' },
    { label: t('pixiv.sort.pages'), value: 'pages' },
    { label: t('pixiv.sort.title'), value: 'title' },
])

/** 排序方向选项。 */
const directionOptions = computed<{ label: string; value: string }[]>(() => [
    { label: t('pixiv.sort.desc'), value: 'desc' },
    { label: t('pixiv.sort.asc'), value: 'asc' },
])

/**
 * 重新读取第一页并回到顶部。
 *
 * @returns 无
 */
function reload(): void {
    // 重试时同样清掉旧选择，避免选中项已不在新一页里。
    clear()
    startIndex.value = 0
    void reloadData()
}

/**
 * 滚动条跳转：按绝对偏移读取目标附近的一页。
 *
 * @param index 目标下标
 * @returns 无
 */
async function onSeek(index: number): Promise<void> {
    await seek(index)
    startIndex.value = Math.max(0, index)
}

/**
 * 切换布局。
 *
 * @param next 目标布局
 * @returns 无
 */
function onLayoutChange(next: AssetLayout): void {
    layout.value = next
}

/**
 * 切换排序字段。
 *
 * @param value 目标字段
 * @returns 无
 */
function onSortChange(value: string): void {
    sort.value = value === 'pages' || value === 'title' ? value : 'updated'
}

/**
 * 切换排序方向。
 *
 * @param value 目标方向
 * @returns 无
 */
function onDirectionChange(value: string): void {
    direction.value = value === 'asc' ? 'asc' : 'desc'
}

/** 查看器队列：当前已加载列表。 */
const viewerQueue = useViewerQueue({
    items: () => items.value,
    nextCursor: () => nextCursor.value,
    loadMore,
    toQueueItem: queueItemFromWork,
})

/**
 * 点击卡片：把当前可见列表交给查看器。
 *
 * @param item 被点击的卡片
 * @returns 无
 */
function onSelectCard(item: PixivCardItem): void {
    const request = viewerQueue.open(item)
    if (request) {
        emit('select', request)
    }
}

watch(total, (value) => emit('total', value))

onMounted(() => {
    void reloadData()
})
</script>

<template>
    <section class="works" :aria-label="t('pixiv.works')">
        <!-- 工具条在滚动区之外：排序与布局不随列表滚走。 -->
        <PxToolbar class="works__toolbar" align="between" :wrap="false">
            <template #left>
                <!-- 来源开关由页面注入，和排序、布局同处一行。 -->
                <slot name="toolbar-leading" />
                <span class="works__count px-numeric">{{ total }}</span>
            </template>
            <template #right>
                <PxSelect
                    :model-value="sort"
                    :options="sortOptions"
                    :placeholder="t('pixiv.sort.label')"
                    :max-width="140"
                    @update:model-value="onSortChange"
                />
                <PxSelect
                    :model-value="direction"
                    :options="directionOptions"
                    :max-width="110"
                    @update:model-value="onDirectionChange"
                />
                <AssetViewSwitch :model-value="layout" @update:model-value="onLayoutChange" />
            </template>
        </PxToolbar>

        <!-- 选中后浮现的批量工具条：收藏与下载共用同一条选择集。 -->
        <PixivBulkBar
            :selectable-count="items.length"
            @select-all="selectAll"
            :count="selectedCount"
            :bookmarking="bookmarking"
            :can-download="false"
            @bookmark="bookmarkSelected"
            @clear="clearSelection"
        />

        <PixivGridView
            class="works__grid"
            :items="cards"
            :layout="layout"
            selectable
            :selected-ids="selected"
            :loading="loading"
            :error="error"
            :loading-more="loadingMore"
            :has-more="nextCursor !== null"
            :total="total"
            :start-index="startIndex"
            :busy="busy"
            :can-download="false"
            :can-bookmark="false"
            :progress-label="t('pixiv.loading')"
            :empty-description="t('pixiv.empty.works')"
            :loading-text="t('common.loading')"
            :error-title="t('common.error')"
            :retry-text="t('common.retry')"
            :loading-more-text="t('pixiv.list.loadingMore')"
            :end-text="t('pixiv.list.end')"
            :reset-token="resetToken"
            @open="onSelectCard"
            @toggle-select="toggleSelect"
            @selection-change="onSelectionChange"
            @load-more="loadMore()"
            @retry-more="loadMore()"
            @retry="reload"
            @seek="onSeek"
        />
    </section>
</template>

<style scoped>
/* 窄屏：排序与方向两个下拉收窄，保证「数量 + 排序 + 方向 + 布局」始终一行。 */
@media (max-width: 599px) {
    .works__toolbar :deep(.ant-select) {
        min-width: 104px;
        flex-shrink: 0;
    }

    .works__toolbar :deep(.ant-select-selection-item) {
        padding-inline-end: 16px;
    }
}

.works {
    display: flex;
    flex: 1;
    min-width: 0;
    min-height: 0;
    flex-direction: column;
    gap: var(--px-space-12);
}

/* 计数与筛选控件同一条视觉线，不额外占一行。 */
.works__count {
    padding: 0 var(--px-space-8);
    border-radius: var(--px-radius-8);
    background: var(--px-color-bg-2);
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    font-variant-numeric: tabular-nums;
    line-height: 20px;
}

/* 批量工具条：与在线列表同一套读法，选中即出现、清空即消失。 */
.works__bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--px-space-8);
    padding: var(--px-space-8) var(--px-space-12);
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-12);
    background: var(--px-color-bg-1);
}

.works__bar-text {
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    font-variant-numeric: tabular-nums;
}

.works__alert {
    margin: 0;
    color: var(--px-color-danger-fg);
    font-size: var(--px-font-size-12);
}

/* 首屏骨架：与作品网格同宽，加载完成后无缝换成真实卡片。 */
.works__skeleton {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(180px, 1fr));
    gap: var(--px-space-12);
}

/* 列表区是页面里唯一的滚动容器：三种布局共用它，不会出现第二根滚动条。 */
.works__scroll {
    display: flex;
    flex: 1;
    min-height: 0;
    flex-direction: column;
    gap: var(--px-space-12);
    overflow-x: hidden;
    overflow-y: auto;
    padding-inline-end: var(--px-space-4);
    overflow-anchor: none;
}

.works__empty {
    display: flex;
    flex: 1;
    align-items: center;
    justify-content: center;
    padding: var(--px-space-40) var(--px-space-16);
}

.works__tail {
    min-height: var(--px-space-8);
    padding-block: var(--px-space-8);
    text-align: center;
}

.works__tail-text {
    display: inline-flex;
    align-items: center;
    gap: var(--px-space-8);
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
}

/* 到底是一段明确的结束态，不再转圈。 */
.works__tail-text--end {
    color: var(--px-color-text-4);
}
</style>
