<script setup lang="ts">
import { computed, ref } from 'vue'
import { PxButton, PxToolbar } from '@xeonsky/app-ui'
import AssetViewSwitch from '@picturex/renderer/components/AssetViewSwitch.vue'
import PixivGridView from './PixivGridView.vue'
import PixivBulkBar from './PixivBulkBar.vue'
import { usePixivSelection } from '../../lib/pixiv-selection'
import { queueItemFromOnline, useViewerQueue } from '../../lib/pixiv-viewer'
import type { PixivWorkOpenRequest } from '../../lib/pixiv-viewer'
import { cardFromOnline, type PixivCardItem } from './pixiv-card'
import { useAssetLayout, type AssetLayout } from '@picturex/renderer/lib/asset-layout'
import { usePixivOnlineData } from '../../lib/pixiv-data'
import { t } from '@picturex/renderer/lib/i18n'
import { describeIpcError } from '@picturex/renderer/lib/ipc-error'

/**
 * 在线作品列表：作者页与标签页共用。
 *
 * 上游按 offset 游标翻页，直到 nextCursor 为 null；每张卡可多选，
 * 选中后在工具条上直接发起批量下载。
 */
const props = defineProps<{
    /** 数据来源：作者作品或标签作品 */
    kind: 'author' | 'tag'
    /** 作者 ID 或标签原文 */
    id: string
    /** 所在页签是否可见；不可见时不请求上游，避免白烧配额 */
    active: boolean
    /** 同步进行中：不自动重载，保持列表稳定 */
    syncing?: boolean
}>()

/** 组件事件。 */
const emit = defineEmits<{
    /** 打开作品查看器：带上当前可见队列与点击项下标 */
    select: [request: PixivWorkOpenRequest]
    /** 批量下载所选作品 */
    download: [illustIds: string[]]
    /** 一次性反馈文案 */
    notice: [text: string]
    /** 列表失败：透传给宿主累计在线连续失败 */
    error: [message: string]
    /** 列表从失败中恢复：透传给宿主清零计数 */
    recovered: []
}>()

/** 滚动容器。 */
/** 自增即让列表回到顶部。 */
const resetToken = ref(0)
/** 已选中的作品号。 */
/** 收藏写入中。 */
const bookmarking = ref(false)
/** 三个布局共用同一偏好。 */
const layout = useAssetLayout()

/** 列表数据：分页、错误文案与刷新信号都在数据层。 */
const {
    items,
    nextCursor,
    loading,
    loadingMore,
    error,
    reload: reloadData,
    loadMore,
    bookmark,
} = usePixivOnlineData({
    kind: () => props.kind,
    id: () => props.id,
    active: () => props.active,
    onReset: () => clear(),
    onReload: () => {
        resetToken.value += 1
    },
})

/** 卡片数据。 */
const cards = computed<PixivCardItem[]>(() => items.value.map(cardFromOnline))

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
 * 首次加载。
 *
 * @returns 无
 */
function load(): void {
    void reloadData()
}

/** 查看器队列：当前已加载列表。 */
const viewerQueue = useViewerQueue({
    items: () => items.value,
    nextCursor: () => nextCursor.value,
    loadMore,
    toQueueItem: queueItemFromOnline,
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
 * 切换布局。
 *
 * @param next 目标布局
 * @returns 无
 */
function onLayoutChange(next: AssetLayout): void {
    layout.value = next
}

/**
 * 快捷收藏/取消收藏单件作品。
 *
 * @param item 作品卡片
 * @returns 无
 */
async function quickBookmark(item: PixivCardItem): Promise<void> {
    if (bookmarking.value) {
        return
    }
    const next = !item.bookmarked
    try {
        await bookmark([item.illustId], next)
    } catch (caught) {
        emit('notice', describeIpcError(caught, t('pixiv.bulk.failed')))
    }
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

/**
 * 发起下载。
 *
 * @returns 无
 */
function downloadSelected(): void {
    if (selected.value.length === 0) {
        return
    }
    emit('download', [...selected.value])
}
</script>

<template>
    <section class="online" :aria-label="t('pixiv.online.title')">
        <PxToolbar class="online__toolbar" align="between">
            <template #left>
                <span class="online__count px-numeric">{{ items.length }}</span>
            </template>
            <template #right>
                <AssetViewSwitch :model-value="layout" @update:model-value="onLayoutChange" />
            </template>
        </PxToolbar>

        <!-- 选中后浮现的批量工具条：收藏与下载共用同一条选择集。 -->
        <PixivBulkBar
            :selectable-count="items.length"
            @select-all="selectAll"
            :count="selectedCount"
            :bookmarking="bookmarking"
            @bookmark="bookmarkSelected"
            @download="downloadSelected"
            @clear="clear"
        />

        <p v-if="syncing" class="online__hint">{{ t('pixiv.online.syncingHint') }}</p>
        <PixivGridView
            :items="cards"
            :layout="layout"
            selectable
            :selected-ids="selected"
            :loading="loading"
            :error="error"
            :loading-more="loadingMore"
            :has-more="nextCursor !== null"
            :busy="loading || loadingMore"
            :progress-label="t('pixiv.loading')"
            :empty-description="t('pixiv.online.empty')"
            :loading-text="t('common.loading')"
            :error-title="t('common.error')"
            :retry-text="t('common.retry')"
            :loading-more-text="t('pixiv.list.loadingMore')"
            :end-text="t('pixiv.list.end')"
            :reset-token="resetToken"
            @open="onSelectCard"
            @toggle-select="toggleSelect"
            @selection-change="onSelectionChange"
            @bookmark="quickBookmark"
            @download="emit('download', [$event.illustId])"
            @load-more="loadMore()"
            @retry-more="loadMore()"
            @retry="load"
            @error="emit('error', $event)"
            @recovered="emit('recovered')"
        >
            <template #empty-actions>
                <PxButton size="small" :loading="loading" @click="load">
                    {{ t('common.refresh') }}
                </PxButton>
            </template>
        </PixivGridView>
    </section>
</template>

<style scoped>
.online {
    display: flex;
    flex: 1;
    min-width: 0;
    min-height: 0;
    flex-direction: column;
    gap: var(--px-space-12);
}

.online__count {
    padding: 0 var(--px-space-8);
    border-radius: var(--px-radius-8);
    background: var(--px-color-bg-2);
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    font-variant-numeric: tabular-nums;
    line-height: 20px;
}

.online__bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--px-space-8);
    padding: var(--px-space-8) var(--px-space-12);
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-12);
    background: var(--px-color-bg-1);
}

.online__bar-text {
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    font-variant-numeric: tabular-nums;
}

.online__hint {
    margin: 0;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
}

.online__alert {
    margin: 0;
    color: var(--px-color-danger-fg);
    font-size: var(--px-font-size-12);
}

.online__scroll {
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

.online__skeleton {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(180px, 1fr));
    gap: var(--px-space-12);
}

.online__empty {
    display: flex;
    flex: 1;
    align-items: center;
    justify-content: center;
    padding: var(--px-space-40) var(--px-space-16);
}

.online__tail {
    min-height: var(--px-space-8);
    padding-block: var(--px-space-8);
    text-align: center;
}

.online__tail-text {
    display: inline-flex;
    align-items: center;
    gap: var(--px-space-8);
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
}

/* 到底是一段明确的结束态，不再转圈。 */
.online__tail-text--end {
    color: var(--px-color-text-4);
}
</style>
