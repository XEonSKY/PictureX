<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import PixivBulkBar from './PixivBulkBar.vue'
import PixivGridView from './PixivGridView.vue'
import { usePixivSelection } from '../lib/pixiv-selection'
import { queueItemFromWork, useViewerQueue } from '../lib/pixiv-viewer'
import type { PixivWorkOpenRequest } from '../lib/pixiv-viewer'
import { cardFromWork, type PixivCardItem } from './pixiv-card'
import { usePixivLocalWorksData } from '../lib/pixiv-data'
import { useAssetLayout } from '../../util/asset-layout'
import { t } from '../../util/i18n'
import { describeIpcError } from '../../util/ipc-error'

/**
 * 按作者或标签筛选的本地作品列表。
 *
 * 与主列表同一套卡片、同一套布局与同一套触底补页，只是查询条件固定为
 * 单个作者或单个标签，供作者页与标签页复用。
 */
const props = defineProps<{
    /** 筛选维度：作者或标签 */
    kind: 'author' | 'tag'
    /** 作者 ID 或标签原文 */
    id: string
    /** 外部刷新信号，递增即重新读取第一页 */
    revision: number
}>()

/** 组件事件。 */
const emit = defineEmits<{
    /** 打开作品查看器：带上当前可见队列与点击项下标 */
    select: [request: PixivWorkOpenRequest]
    /** 完整总数变化 */
    total: [count: number]
}>()

/** 滚动容器。 */
/** 自增即让列表回到顶部。 */
const resetToken = ref(0)
/** 布局偏好与主列表共用。 */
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
    bookmark: bookmarkMany,
    seek,
} = usePixivLocalWorksData({
    kind: () => props.kind,
    id: () => props.id,
    revision: () => props.revision,
    onReload: () => {
        startIndex.value = 0
        resetToken.value += 1
    },
})

/** 当前窗口在完整列表中的起始下标。 */
const startIndex = ref(0)

/** 卡片数据。 */
const cards = computed<PixivCardItem[]>(() => items.value.map(cardFromWork))

/** 已勾选的作品号；本地作品只支持收藏，不提供下载。 */

/** 批量收藏写入中。 */
const bookmarking = ref(false)

/** 批量提示。 */
const bulkNote = ref<string | null>(null)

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
 * 批量收藏或取消收藏已选作品。
 *
 * @param bookmarked true 收藏，false 取消收藏
 * @returns 无
 */
async function bookmarkSelected(bookmarked: boolean): Promise<void> {
    if (selected.value.length === 0 || bookmarking.value) {
        return
    }
    bookmarking.value = true
    bulkNote.value = null
    try {
        await bookmarkMany([...selected.value], bookmarked)
        clear()
    } catch (caught) {
        bulkNote.value = describeIpcError(caught, t('common.error'))
    } finally {
        bookmarking.value = false
    }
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

/**
 * 重新读取第一页。
 *
 * @returns 无
 */
function refresh(): void {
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

watch(total, (value) => emit('total', value))

onMounted(() => {
    void reloadData()
})
</script>

<template>
    <section class="local" :aria-label="t('pixiv.works')">
        <div class="local__toolbar">
            <span class="local__count px-numeric">{{ total }}</span>
            <!-- 本地作品已落盘，批量条只保留收藏与清空，不再提供下载。 -->
            <PixivBulkBar
                :selectable-count="items.length"
                @select-all="selectAll"
                :count="selectedCount"
                :bookmarking="bookmarking"
                :can-download="false"
                @bookmark="bookmarkSelected"
                @clear="clear"
            />
        </div>
        <p v-if="bulkNote" class="local__alert" role="alert">{{ bulkNote }}</p>
        <PixivGridView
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
            :busy="loading || loadingMore"
            :can-download="false"
            :can-bookmark="false"
            :progress-label="t('pixiv.loading')"
            :empty-description="t('pixiv.empty.works')"
            :loading-text="t('common.loading')"
            :error-title="t('common.error')"
            :retry-text="t('common.retry')"
            :loading-more-text="t('common.loading')"
            :end-text="t('pixiv.list.end')"
            :reset-token="resetToken"
            @open="onSelectCard"
            @toggle-select="toggleSelect"
            @selection-change="onSelectionChange"
            @load-more="loadMore()"
            @retry-more="loadMore()"
            @retry="refresh"
            @seek="onSeek"
        />
    </section>
</template>

<style scoped>
.local {
    display: flex;
    flex: 1;
    min-width: 0;
    min-height: 0;
    flex-direction: column;
    gap: var(--px-space-8);
}

.local__toolbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--px-space-8);
    padding-inline: var(--px-page-gutter);
}

.local__count {
    padding: 0 var(--px-space-8);
    border-radius: var(--px-radius-8);
    background: var(--px-color-bg-2);
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    font-variant-numeric: tabular-nums;
    line-height: 20px;
}

.local__alert {
    margin: 0;
    color: var(--px-color-danger-fg);
    font-size: var(--px-font-size-12);
}

.local__scroll {
    display: flex;
    flex: 1;
    min-height: 0;
    flex-direction: column;
    gap: var(--px-space-12);
    overflow-x: hidden;
    overflow-y: auto;
    padding-inline-end: var(--px-space-4);
}

.local__skeleton {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(180px, 1fr));
    gap: var(--px-space-12);
}

.local__empty {
    display: flex;
    flex: 1;
    align-items: center;
    justify-content: center;
    padding: var(--px-space-40) var(--px-space-16);
}

.local__tail {
    min-height: var(--px-space-8);
    padding-block: var(--px-space-8);
    text-align: center;
}

.local__tail-text {
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
}
</style>
