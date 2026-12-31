<script setup lang="ts">
import { computed, ref } from 'vue'
import type { PixivOnlineWork, PixivWorkSummary } from '../../contracts'
import PxButton from '../../design-system/components/PxButton.vue'
import PxEmpty from '../../design-system/components/PxEmpty.vue'
import PxSelect from '../../design-system/components/PxSelect.vue'
import PxToolbar from '../../design-system/components/PxToolbar.vue'
import AssetViewSwitch from '../../components/AssetViewSwitch.vue'
import PixivGridView from './PixivGridView.vue'
import { usePixivSelection } from '../lib/pixiv-selection'
import { queueItemFromOnline, queueItemFromWork, useViewerQueue } from '../lib/pixiv-viewer'
import type { PixivWorkOpenRequest } from '../lib/pixiv-viewer'
import { cardFromOnline, cardFromWork, type PixivCardItem } from './pixiv-card'
import { useAssetLayout, type AssetLayout } from '../../util/asset-layout'
import type { PixivSearchSort, PixivSearchTarget } from '../api/pixiv'
import { usePixivSearchData } from '../lib/pixiv-data'
import { t } from '../../util/i18n'

/**
 * 搜索视图：按顶栏提交的关键词找作品。
 *
 * 数据来源跟随页面顶部的「本地 / 在线」开关：在线象限走上游搜索（可切排序），
 * 本地象限复用作品库的 search 参数。卡片、布局、触底补页与批量下载都与其它列表同构。
 */
const props = defineProps<{
    /** 数据来源：本地作品库或上游搜索 */
    source: 'local' | 'online'
    /** 已提交的关键词 */
    word: string
    /** 宿主已知的登录态：未登录时不给在线搜索发请求 */
    configured: boolean
    /** 外部刷新信号，递增即重新读取第一页 */
    revision: number
}>()

/** 组件事件。 */
const emit = defineEmits<{
    /** 打开作品查看器：带上当前可见队列与点击项下标 */
    select: [request: PixivWorkOpenRequest]
    /** 批量下载所选作品 */
    download: [illustIds: string[]]
    /** 需要登录：交给宿主切到设置页 */
    'need-login': []
    /** 列表失败：透传给宿主累计在线连续失败 */
    error: [message: string]
    /** 列表从失败中恢复：透传给宿主清零计数 */
    recovered: []
}>()

/** 滚动容器。 */
/** 自增即让列表回到顶部。 */
const resetToken = ref(0)
/** 在线搜索排序：默认新到旧。 */
const sort = ref<PixivSearchSort>('new')
/** 在线搜索对象：默认部分匹配标签。 */
const target = ref<PixivSearchTarget>('tags')
/** 已选中的作品号：多选只服务批量下载。 */
/** 三个布局共用同一偏好。 */
const layout = useAssetLayout()

/** 搜索数据：本地与在线两套分页由数据层统一管理。 */
const {
    online,
    needLogin,
    items,
    total,
    loading,
    loadingMore,
    error,
    nextCursor,
    reload: reloadData,
    loadMore,
} = usePixivSearchData({
    source: () => props.source,
    word: () => props.word,
    configured: () => props.configured,
    revision: () => props.revision,
    sort: () => sort.value,
    target: () => target.value,
    onReset: () => clear(),
    onReload: () => {
        resetToken.value += 1
    },
})
/** 卡片数据。 */
const cards = computed<PixivCardItem[]>(() =>
    online.value
        ? items.value.map((entry) => cardFromOnline(entry as PixivOnlineWork))
        : items.value.map((entry) => cardFromWork(entry as PixivWorkSummary)),
)
/** 已选数量。 */
/** 选中状态：与相册共用同一份区间算法，支持 Shift 连选。 */
const { selected, toggleSelect, clear } = usePixivSelection(() => items.value)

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
/** 进度条是否在途：首屏与翻页都算。 */
const busy = computed<boolean>(() => loading.value || loadingMore.value)

/** 排序选项：只在在线象限出现。 */
const sortOptions = computed<{ label: string; value: string }[]>(() => [
    { label: t('pixiv.search.sort.new'), value: 'new' },
    { label: t('pixiv.search.sort.old'), value: 'old' },
    { label: t('pixiv.search.sort.popular'), value: 'popular' },
    { label: t('pixiv.search.sort.popularMale'), value: 'popular_male' },
    { label: t('pixiv.search.sort.popularFemale'), value: 'popular_female' },
    { label: t('pixiv.search.sort.related'), value: 'related' },
])

/** 搜索对象选项：与上游 search_target 一一对应。 */
const targetOptions = computed<{ label: string; value: string }[]>(() => [
    { label: t('pixiv.search.target.tags'), value: 'tags' },
    { label: t('pixiv.search.target.exactTags'), value: 'exact_tags' },
    { label: t('pixiv.search.target.titleAndCaption'), value: 'title_and_caption' },
])

/**
 * 切换搜索对象。
 *
 * @param value 目标搜索对象
 * @returns 无
 */
function onTargetChange(value: string): void {
    const next: PixivSearchTarget =
        value === 'exact_tags' || value === 'title_and_caption' ? value : 'tags'
    if (next !== target.value) {
        target.value = next
    }
}

/**
 * 读取当前来源的第一页并回到顶部。
 *
 * @returns 无
 */
function reload(): void {
    // 重试时同样清掉旧选择，避免选中项已不在结果里。
    clear()
    void reloadData()
}

/**
 * 切换排序，仅对在线搜索有效。
 *
 * @param value 目标排序值
 * @returns 无
 */
function onSortChange(value: string): void {
    const allowed: PixivSearchSort[] = [
        'new',
        'old',
        'popular',
        'popular_male',
        'popular_female',
        'related',
    ]
    const next: PixivSearchSort = allowed.includes(value as PixivSearchSort)
        ? (value as PixivSearchSort)
        : 'new'
    if (next === sort.value) {
        return
    }
    sort.value = next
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
 * 清空选择。
 *
 * @returns 无
 */
function clearSelection(): void {
    clear()
}

/**
 * 发起批量下载并清空选择。
 *
 * @returns 无
 */
function downloadSelected(): void {
    if (selected.value.length === 0) {
        return
    }
    emit('download', [...selected.value])
    clear()
}

/** 查看器队列：当前已加载列表。 */
const viewerQueue = useViewerQueue({
    items: () => items.value,
    nextCursor: () => nextCursor.value,
    loadMore,
    toQueueItem: (entry) =>
        online.value
            ? queueItemFromOnline(entry as PixivOnlineWork)
            : queueItemFromWork(entry as PixivWorkSummary),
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
</script>

<template>
    <section class="search" :aria-label="t('pixiv.search.title')">
        <PxToolbar class="search__bar" align="between" :wrap="false">
            <template #left>
                <slot name="toolbar-leading" />
                <span class="search__word">{{
                    t('pixiv.search.keyword', { word: props.word })
                }}</span>
                <PxSelect
                    v-if="online"
                    :model-value="target"
                    :options="targetOptions"
                    :max-width="140"
                    @update:model-value="onTargetChange"
                />
                <PxSelect
                    v-if="online"
                    :model-value="sort"
                    :options="sortOptions"
                    :max-width="140"
                    @update:model-value="onSortChange"
                />
                <span v-if="!online" class="search__count px-numeric">{{ total }}</span>
            </template>
            <template #right>
                <AssetViewSwitch
                    size="md"
                    :model-value="layout"
                    @update:model-value="onLayoutChange"
                />
            </template>
        </PxToolbar>

        <!-- 在线搜索未登录：给登录引导，不显示上游错误。 -->
        <div v-if="needLogin" class="search__login">
            <PxEmpty icon="star" :description="t('pixiv.search.needLogin')">
                <PxButton type="primary" @click="emit('need-login')">
                    {{ t('pixiv.authorize') }}
                </PxButton>
            </PxEmpty>
        </div>

        <template v-else>
            <!-- 选中后浮现的批量工具条。 -->
            <div v-if="selectedCount > 0" class="search__selection" role="status">
                <span class="search__selection-text">
                    {{ t('pixiv.bulk.selected', { count: selectedCount }) }}
                </span>
                <PxButton type="primary" @click="downloadSelected">
                    {{ t('pixiv.bulk.download', { count: selectedCount }) }}
                </PxButton>
                <PxButton @click="clearSelection">
                    {{ t('pixiv.online.clear') }}
                </PxButton>
            </div>

            <PixivGridView
                :items="cards"
                :layout="layout"
                selectable
                :selected-ids="selected"
                :loading="loading"
                :error="error"
                :loading-more="loadingMore"
                :has-more="nextCursor !== null"
                :busy="busy"
                :can-bookmark="false"
                :progress-label="t('pixiv.search.loading')"
                icon="search"
                :empty-description="t('pixiv.search.empty', { word: props.word })"
                :loading-text="t('common.loading')"
                :error-title="t('common.error')"
                :retry-text="t('common.retry')"
                :loading-more-text="t('common.loading')"
                :end-text="t('pixiv.list.end')"
                :reset-token="resetToken"
                @open="onSelectCard"
                @toggle-select="toggleSelect"
                @selection-change="onSelectionChange"
                @download="emit('download', [$event.illustId])"
                @load-more="loadMore()"
                @retry-more="loadMore()"
                @retry="reload"
                @error="emit('error', $event)"
                @recovered="emit('recovered')"
            />
        </template>
    </section>
</template>

<style scoped>
.search {
    display: flex;
    flex: 1;
    min-width: 0;
    min-height: 0;
    flex-direction: column;
    gap: var(--px-space-12);
}

.search__bar {
    padding-inline: var(--px-page-gutter);
}

.search__word {
    overflow: hidden;
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    line-height: 18px;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.search__count {
    display: inline-flex;
    height: 24px;
    align-items: center;
    padding: 0 var(--px-space-12);
    border-radius: var(--px-radius-full);
    background: var(--px-color-bg-2);
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    font-variant-numeric: tabular-nums;
    line-height: 24px;
}

.search__login {
    display: flex;
    flex: 1;
    min-height: 0;
    align-items: center;
    justify-content: center;
    padding: var(--px-space-40) var(--px-space-16);
}

/* 批量工具条：与其它列表同一套读法，选中即出现、清空即消失。 */
.search__selection {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--px-space-8);
    margin-inline: var(--px-page-gutter);
    padding: var(--px-space-8) var(--px-space-12);
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-12);
    background: var(--px-color-bg-1);
}

.search__selection-text {
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    line-height: 18px;
    font-variant-numeric: tabular-nums;
}

.search__alert {
    margin: 0;
    color: var(--px-color-danger-fg);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

/* 结果区是视图里唯一的滚动容器：三种布局共用它，不会出现第二根滚动条。 */
.search__scroll {
    display: flex;
    flex: 1;
    min-height: 0;
    flex-direction: column;
    gap: var(--px-space-12);
    overflow-x: hidden;
    overflow-y: auto;
    padding-inline-end: var(--px-space-4);
}

.search__skeleton {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(180px, 1fr));
    gap: var(--px-space-12);
}

.search__empty {
    display: flex;
    flex: 1;
    align-items: center;
    justify-content: center;
    padding: var(--px-space-40) var(--px-space-16);
}

.search__tail {
    min-height: var(--px-space-8);
    padding-block: var(--px-space-8);
    text-align: center;
}

.search__tail-text {
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}
</style>
