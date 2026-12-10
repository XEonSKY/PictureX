<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { PixivFeedKind, PixivRankingMode } from '@picturex/contracts'
import { PxButton, PxEmpty, PxInput, PxSegmented, PxSelect, PxToolbar } from '@xeonsky/app-ui'
import type { PxSegmentedItem } from '@xeonsky/app-ui'
import AssetViewSwitch from '@picturex/renderer/components/AssetViewSwitch.vue'
import PixivGridView from './PixivGridView.vue'
import PixivBulkBar from './PixivBulkBar.vue'
import { usePixivSelection } from '../../lib/pixiv-selection'
import { queueItemFromOnline, useViewerQueue } from '../../lib/pixiv-viewer'
import type { PixivWorkOpenRequest } from '../../lib/pixiv-viewer'
import { cardFromOnline, type PixivCardItem } from './pixiv-card'
import { useAssetLayout, type AssetLayout } from '@picturex/renderer/lib/asset-layout'
import { usePixivFeedData } from '../../lib/pixiv-data'
import { t } from '@picturex/renderer/lib/i18n'
import { describeIpcError } from '@picturex/renderer/lib/ipc-error'

/**
 * 在线推荐流：Pixiv 首页「在线」象限。
 *
 * 顶部四个小页签对应上游的推荐 / 关注 / 热门 / 最新，默认停在「推荐」——
 * 与 Pixiv 首页一致，登录后第一眼是给自己挑的作品。四个来源都要登录，
 * 未登录时直接给登录引导，不发必然失败的请求。列表按上游 offset 游标无限加载。
 */
const props = defineProps<{
    /** 外部刷新信号，递增即重新读取第一页 */
    revision: number
    /** 宿主已知的登录态：未登录时直接不给推荐流发请求 */
    configured: boolean
    /** 是否处于可见象限；不可见时不请求上游 */
    active: boolean
    /** 宿主指定的初始页签：首页「发现」入口用它决定落在哪个流 */
    feedKind?: PixivFeedKind
    /** 入口点击序号：递增即按 feedKind 再切一次页签 */
    feedNonce?: number
}>()

/** 组件事件。 */
const emit = defineEmits<{
    /** 点击作品卡：带上当前可见队列与点击项下标 */
    select: [request: PixivWorkOpenRequest]
    /** 需要登录：交给宿主切到设置页 */
    'need-login': []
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
/** 当前页签：默认「推荐」，与 Pixiv 首页一致；首页入口可指定落点。 */
const kind = ref<PixivFeedKind>(props.feedKind ?? 'recommend')
/** 排行榜模式：默认日榜。 */
const rankingMode = ref<PixivRankingMode>('day')
/** 生效的排行榜日期；空串表示当日。 */
const rankingDate = ref('')
/** 日期输入框草稿：回车或失焦时才生效。 */
const rankingDateDraft = ref('')

/** 全部排行榜模式，顺序与上游 mode 列表一致。 */
const rankingModeValues: PixivRankingMode[] = [
    'day',
    'day_male',
    'day_female',
    'week',
    'week_original',
    'week_rookie',
    'month',
    'day_ai',
    'day_r18_ai',
    'day_r18',
    'week_r18',
    'week_r18g',
]

/** 排行榜模式选项。 */
const rankingModes = computed<{ label: string; value: string }[]>(() =>
    rankingModeValues.map((value) => ({ value, label: t(`pixiv.ranking.mode.${value}`) })),
)

/**
 * 切换排行榜模式。
 *
 * @param value 上游模式值
 * @returns 无
 */
function onRankingMode(value: string): void {
    rankingMode.value = rankingModeValues.includes(value as PixivRankingMode)
        ? (value as PixivRankingMode)
        : 'day'
}

/**
 * 应用日期草稿：空串表示当日；格式不符时回退到已生效值。
 *
 * @returns 无
 */
function applyRankingDate(): void {
    const text = rankingDateDraft.value.trim()
    if (text === '') {
        rankingDate.value = ''
        return
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) {
        rankingDateDraft.value = rankingDate.value
        return
    }
    rankingDate.value = text
}

/**
 * 回到当日榜。
 *
 * @returns 无
 */
function clearRankingDate(): void {
    rankingDateDraft.value = ''
    rankingDate.value = ''
}
/** 已选中的作品号：多选只服务批量收藏与下载。 */
/** 收藏写入中。 */
const bookmarking = ref(false)
/** 三个布局共用同一偏好。 */
const layout = useAssetLayout()
/** 列表数据：分页、错误文案、登录引导与刷新信号都在数据层。 */
const {
    items,
    nextCursor,
    loading,
    loadingMore,
    error,
    needLogin,
    loadMore,
    start,
    retryLogin: retryLoginStatus,
    bookmark,
} = usePixivFeedData({
    kind: () => kind.value,
    mode: () => rankingMode.value,
    date: () => rankingDate.value,
    revision: () => props.revision,
    configured: () => props.configured,
    active: () => props.active,
    onReset: () => clear(),
    onReload: () => {
        resetToken.value += 1
    },
})

/** 卡片数据。 */
const cards = computed<PixivCardItem[]>(() => items.value.map(cardFromOnline))

/** 页签选项。 */
const kinds = computed<PxSegmentedItem[]>(() => [
    { value: 'recommend', label: t('pixiv.feed.recommend') },
    { value: 'follow', label: t('pixiv.feed.follow') },
    { value: 'ranking', label: t('pixiv.feed.ranking') },
    { value: 'new', label: t('pixiv.feed.new') },
])

/** 分段控件的字符串值 ↔ 数据流类型。 */
const kindValue = computed<string>({
    get: () => kind.value,
    set: (value) => {
        if (value !== kind.value) {
            selectKind(value as PixivFeedKind)
        }
    },
})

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

/** 进度条是否在途：首屏与翻页都算。 */
const busy = computed<boolean>(() => loading.value || loadingMore.value)

/**
 * 切换页签。
 *
 * @param next 目标页签
 * @returns 无
 */
function selectKind(next: PixivFeedKind): void {
    if (next === kind.value) {
        return
    }
    kind.value = next
}

// 首页「发现」入口改写页签：序号递增即视为一次新的进入请求，重复点同一入口也生效。
watch(
    () => [props.feedKind, props.feedNonce] as const,
    ([next]) => {
        if (next && next !== kind.value) {
            kind.value = next
        }
    },
)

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
 * 收藏写入失败不回滚整批：成功的作品立即更新卡片星标，失败的只在提示条里点名。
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
        if (result.failed.length === 0) {
            emit(
                'notice',
                t(bookmarked ? 'pixiv.bulk.bookmarkDone' : 'pixiv.bulk.unbookmarkDone', {
                    count: result.bookmarked.length,
                }),
            )
        } else {
            emit(
                'notice',
                t('pixiv.bulk.bookmarkPartial', {
                    count: result.bookmarked.length,
                    failed: result.failed.length,
                }),
            )
        }
    } catch (caught) {
        emit('notice', describeIpcError(caught, t('pixiv.bulk.failed')))
    } finally {
        bookmarking.value = false
    }
}

/**
 * 批量下载所选作品。
 *
 * @returns 无
 */
function downloadSelected(): void {
    if (selected.value.length === 0) {
        return
    }
    emit('download', [...selected.value])
}

/**
 * 打开登录入口前先确认一次登录态：宿主传进来的 configured 可能已经过期。
 *
 * @returns 无
 */
async function retryLogin(): Promise<void> {
    if (await retryLoginStatus()) {
        return
    }
    emit('need-login')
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
</script>

<template>
    <section class="feed" :aria-label="t('pixiv.feed.title')">
        <PxToolbar class="feed__bar" align="between" :wrap="false">
            <template #left>
                <slot name="toolbar-leading" />
                <PxSegmented
                    v-model="kindValue"
                    class="feed__tabs"
                    :items="kinds"
                    :label="t('pixiv.feed.title')"
                />
            </template>
            <template #right>
                <AssetViewSwitch :model-value="layout" @update:model-value="onLayoutChange" />
            </template>
        </PxToolbar>

        <!-- 排行榜：模式与日期都直接对应上游参数，切换即重新读第一页。 -->
        <PxToolbar
            v-if="kind === 'ranking'"
            class="feed__rank"
            align="between"
            :wrap="true"
            :aria-label="t('pixiv.ranking.title')"
        >
            <template #left>
                <PxSelect
                    class="feed__rank-mode"
                    :model-value="rankingMode"
                    :options="rankingModes"
                    @update:model-value="onRankingMode"
                />
                <PxInput
                    v-model="rankingDateDraft"
                    class="feed__rank-date"
                    :placeholder="t('pixiv.ranking.datePlaceholder')"
                    @keydown.enter="applyRankingDate"
                    @blur="applyRankingDate"
                />
                <PxButton size="small" type="text" @click="clearRankingDate">
                    {{ t('pixiv.ranking.today') }}
                </PxButton>
            </template>
        </PxToolbar>

        <!-- 选中后浮现的批量工具条：收藏与下载共用同一条选择集。 -->
        <PixivBulkBar
            :selectable-count="items.length"
            @select-all="selectAll"
            :count="selectedCount"
            :bookmarking="bookmarking"
            :can-bookmark="configured"
            @bookmark="bookmarkSelected"
            @download="downloadSelected"
            @clear="clear"
        />

        <!-- 推荐流未登录：给登录引导，不显示上游错误。 -->
        <div v-if="needLogin" class="feed__login">
            <PxEmpty icon="star" :description="t('pixiv.feed.needLogin')">
                <PxButton type="primary" @click="retryLogin">
                    {{ t('pixiv.authorize') }}
                </PxButton>
            </PxEmpty>
        </div>

        <template v-else>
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
                :progress-label="t('pixiv.feed.loading')"
                :empty-description="t('pixiv.feed.empty')"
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
                @retry="start"
                @error="emit('error', $event)"
                @recovered="emit('recovered')"
            />
        </template>
    </section>
</template>

<style scoped>
.feed {
    display: flex;
    flex: 1;
    min-width: 0;
    min-height: 0;
    flex-direction: column;
    gap: var(--px-space-12);
}

/* 在线来源做成胶囊组：一眼看清「现在看的是哪个流」，也把刷新入口收在右侧。 */
.feed__tabs {
    display: inline-flex;
    align-items: center;
    gap: var(--px-space-2);
    padding: var(--px-space-2);
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-full);
    background: var(--px-color-bg-2);
}

.feed__tab {
    padding: var(--px-space-4) var(--px-space-12);
    border: 0;
    border-radius: var(--px-radius-full);
    background: transparent;
    color: var(--px-color-text-3);
    cursor: pointer;
    font-family: inherit;
    font-size: var(--px-font-size-12);
    line-height: 20px;
    white-space: nowrap;
    transition:
        color var(--px-motion-fast) var(--px-ease-standard),
        background-color var(--px-motion-fast) var(--px-ease-standard);
}

.feed__tab:hover {
    color: var(--px-color-text-1);
}

.feed__tab--active {
    background: var(--px-color-bg-1);
    color: var(--px-color-brand);
    font-weight: var(--px-font-weight-medium);
}

.feed__tab:focus-visible {
    border-radius: var(--px-radius-4);
    outline: 2px solid var(--px-color-brand);
    outline-offset: 2px;
}

.feed__rank {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--px-space-8);
}

.feed__rank-mode {
    min-width: 132px;
}

.feed__rank-date {
    width: 132px;
}

.feed__login {
    display: flex;
    flex: 1;
    min-height: 0;
    align-items: center;
    justify-content: center;
    padding: var(--px-space-40) var(--px-space-16);
}

.feed__alert {
    margin: 0;
    color: var(--px-color-danger-fg);
    font-size: var(--px-font-size-12);
}

.feed__scroll {
    display: flex;
    flex: 1;
    min-height: 0;
    flex-direction: column;
    gap: var(--px-space-12);
    overflow-x: hidden;
    overflow-y: auto;
    padding-inline-end: var(--px-space-4);
    /* 瀑布流按绝对定位落位，关掉滚动锚定，避免首屏替换时整列被推离顶部。 */
    overflow-anchor: none;
}

.feed__skeleton {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(180px, 1fr));
    gap: var(--px-space-12);
}

.feed__empty {
    display: flex;
    flex: 1;
    align-items: center;
    justify-content: center;
    padding: var(--px-space-40) var(--px-space-16);
}

.feed__tail {
    min-height: var(--px-space-8);
    padding-block: var(--px-space-8);
    text-align: center;
}

.feed__tail-text {
    display: inline-flex;
    align-items: center;
    gap: var(--px-space-8);
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
}

/* 到底是一段明确的结束态，不再转圈，也不留一个空白的加载位。 */
.feed__tail-text--end {
    color: var(--px-color-text-4);
}

@media (prefers-reduced-motion: reduce) {
    .feed__tab {
        transition: none;
    }
}
</style>
