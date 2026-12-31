<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { PixivTagSummary } from '../../contracts'
import PxButton from '../../design-system/components/PxButton.vue'
import PxEmpty from '../../design-system/components/PxEmpty.vue'
import PxIcon from '../../design-system/components/PxIcon.vue'
import PxIconButton from '../../design-system/components/PxIconButton.vue'
import PxInput from '../../design-system/components/PxInput.vue'
import PxStatePanel from '../../design-system/components/PxStatePanel.vue'
import PixivRemoteThumb from './PixivRemoteThumb.vue'
import { listPixivTags, refreshPixivTagCovers } from '../api/pixiv'
import { t } from '../../util/i18n'
import { describeIpcError } from '../../util/ipc-error'
import { useInfiniteScroll } from '../lib/use-infinite-scroll'
import { mergeIncrementalItems } from '../lib/pixiv-merge'
import { pixivTagGridMetrics } from '../lib/pixiv-virtual/grid-window'
import { usePixivFixedGrid } from '../lib/pixiv-virtual/use-pixiv-fixed-grid'
import { usePixivOfflineMode } from '../lib/pixiv-offline'

/** 组件属性。 */
const props = defineProps<{
    /** 外部刷新信号 */
    revision: number
    /** 数据来源：本地模式只显示本地代表图，在线模式可回源封面 */
    source: 'local' | 'online'
}>()

/** 单页标签条数：后端契约上限 200，取 120。 */
const PAGE_SIZE = 120

/** 单次补标签图标的数量：与后端标签图标批量补全契约上限一致。 */
const TAG_ICON_BATCH = 20

/** 组件事件。 */
const emit = defineEmits<{
    /** 打开标签详情 */
    select: [tag: string]
}>()

/** 标签列表。 */
const tags = ref<PixivTagSummary[]>([])
/** 完整总数。 */
const total = ref(0)
/** 已加载窗口在完整列表中的起点。 */
const startIndex = ref(0)
/** 下一页游标。 */
const cursor = ref<string | null>(null)
/** 搜索关键词。 */
const search = ref('')
/** 加载中。 */
const loading = ref(true)
/** 追加中。 */
const loadingMore = ref(false)
/** 失败文案。 */
const error = ref<string | null>(null)
/** 按 offset 替换窗口中。 */
const seeking = ref(false)
/** 搜索防抖定时器。 */
let searchTimer: number | undefined
/** 离线态：未登录时不去标签详情接口补图标，只展示已缓存或占位。 */
const offline = usePixivOfflineMode()
/** 本次挂载内已经尝试补过图标的标签，避免失败后反复请求。 */
const attemptedIcons = new Set<string>()
/** 图标补全代次：切换列表窗口或卸载时递增，让旧的补全循环及时停下。 */
let iconGeneration = 0
/** 是否已有图标补全循环在跑：同一时间只保留一条串行批次链，避免滚动时叠加并发请求。 */
let iconLoopRunning = false

/** 是否还有下一页。 */
const hasMore = computed<boolean>(() => cursor.value !== null)

/**
 * 是否允许自动触底加载。
 *
 * 加载中、没有下一页或已出错时返回 false，避免滚动事件重复请求标签列表。
 *
 * @returns 可以加载时为 true
 */
function canAutoLoad(): boolean {
    return (
        !loading.value &&
        !loadingMore.value &&
        !seeking.value &&
        error.value === null &&
        cursor.value !== null &&
        startIndex.value + tags.value.length >= total.value
    )
}

/** 滚动到底部自动加载；手动按钮保留为兜底。 */
const {
    scrollElement,
    setScrollElement,
    onScroll: onBottomScroll,
} = useInfiniteScroll({
    canLoad: canAutoLoad,
    load: loadMore,
    threshold: 300,
})

/** 标签网格根节点：虚拟窗口的占位容器，宽度变化时据此重算列数。 */
const gridRef = ref<HTMLElement | null>(null)

/** 固定行高网格的虚拟窗口：完整高度按 total 展开，窗口起点由 startIndex 决定。 */
const {
    range,
    gridStyle,
    windowStyle,
    onScroll: onVirtualScroll,
    measure: measureGrid,
} = usePixivFixedGrid({
    scrollElement,
    gridElement: gridRef,
    count: () => tags.value.length,
    total: () => total.value,
    startIndex: () => startIndex.value,
    metrics: pixivTagGridMetrics,
    onWindowRequest: requestWindow,
})

/** 当前窗口内需要渲染的标签。 */
const visibleTags = computed<PixivTagSummary[]>(() =>
    tags.value.slice(range.value.startIndex, range.value.endIndex),
)

/**
 * 滚动事件：虚拟窗口与触底加载共用一个入口。
 *
 * 两段逻辑各自按帧/时间片节流，不会在同一滚动事件里重复读取布局。
 *
 * @returns 无
 */
function handleScroll(): void {
    onVirtualScroll()
    onBottomScroll()
    // 可见区滚到新窗口后，及时为刚出现的标签补上标签详情图标。
    void hydrateIcons()
}

/**
 * 为当前列表里缺图标的标签批量补全标签详情图标。
 *
 * 每批最多 {@link TAG_ICON_BATCH} 个，结果按标签合并回列表；单个标签失败由服务端
 * 计入失败不影响整批，整批请求失败时保持占位、本次挂载不再重复尝试。
 * 加载、翻页与窗口切换后都会调用，已尝试过的标签自动跳过。
 *
 * @returns 无
 */
async function hydrateIcons(): Promise<void> {
    if (offline.value || iconLoopRunning) {
        return
    }
    iconLoopRunning = true
    const generation = iconGeneration
    try {
        for (;;) {
            if (generation !== iconGeneration) {
                return
            }
            const batch = tags.value
                .filter(
                    (entry) =>
                        entry.coverSource === 'placeholder' && !attemptedIcons.has(entry.tag),
                )
                .slice(0, TAG_ICON_BATCH)
            if (batch.length === 0) {
                return
            }
            for (const entry of batch) {
                attemptedIcons.add(entry.tag)
            }
            try {
                const result = await refreshPixivTagCovers(batch.map((entry) => entry.tag))
                if (generation !== iconGeneration) {
                    return
                }
                const icons = new Map(result.items.map((icon) => [icon.tag, icon]))
                tags.value = tags.value.map((entry) => {
                    const icon = icons.get(entry.tag)
                    if (!icon) {
                        return entry
                    }
                    return {
                        ...entry,
                        coverLocalUrl: icon.coverLocalUrl,
                        coverRemoteUrl: icon.coverRemoteUrl,
                        coverSource: icon.coverSource,
                        coverFetchedAt: icon.coverFetchedAt,
                        complete: entry.complete || icon.coverSource !== 'placeholder',
                    }
                })
            } catch {
                // 图标补全失败静默：保持占位，下次进入标签页或刷新时再试。
                return
            }
        }
    } finally {
        // 被 restartIcons 换代时新循环会接管标记，旧循环不能清掉它。
        if (generation === iconGeneration) {
            iconLoopRunning = false
        }
    }
}

/**
 * 重置图标补全状态并重新开始。
 *
 * 列表整体重载或搜索词变化时调用：让上一轮补全的迟到结果作废，并允许失败过的
 * 标签重新尝试。
 *
 * @returns 无
 */
function restartIcons(): void {
    iconGeneration += 1
    attemptedIcons.clear()
    iconLoopRunning = false
    void hydrateIcons()
}

/**
 * 重置已加载窗口与滚动位置。
 *
 * 刷新与搜索都会回到完整列表顶部，避免旧窗口起点影响新结果。
 *
 * @returns 无
 */
function resetWindow(): void {
    startIndex.value = 0
    const scroller = scrollElement.value
    if (scroller) {
        scroller.scrollTop = 0
    }
    measureGrid()
}

/**
 * 读取第一页标签。
 *
 * @returns 无
 */
async function load(): Promise<void> {
    resetWindow()
    loading.value = true
    error.value = null
    try {
        const page = await listPixivTags({
            limit: PAGE_SIZE,
            ...(search.value.trim() ? { search: search.value.trim() } : {}),
        })
        tags.value = page.items
        total.value = page.total
        cursor.value = page.nextCursor
        restartIcons()
    } catch (caught) {
        error.value = describeIpcError(caught, t('common.error'))
    } finally {
        loading.value = false
    }
}

/**
 * 追加下一页。
 *
 * @returns 无
 */
async function loadMore(): Promise<void> {
    if (loading.value || loadingMore.value || seeking.value || cursor.value === null) {
        return
    }
    loadingMore.value = true
    error.value = null
    try {
        const page = await listPixivTags({
            cursor: cursor.value,
            limit: PAGE_SIZE,
            ...(search.value.trim() ? { search: search.value.trim() } : {}),
        })
        tags.value = [...tags.value, ...page.items]
        total.value = page.total
        cursor.value = page.nextCursor
        void hydrateIcons()
    } catch (caught) {
        error.value = describeIpcError(caught, t('common.error'))
    } finally {
        loadingMore.value = false
    }
}

/**
 * 按 offset 拉取目标页并替换当前窗口。
 *
 * 目标页按 PAGE_SIZE 对齐；与窗口末尾同页时继续走游标追加，保持原有翻页语义。
 *
 * @param targetIndex 可见区建议的窗口起点
 * @param adjacent 目标是否紧贴当前窗口末尾
 * @returns 无
 */
async function requestWindow(targetIndex: number, adjacent: boolean): Promise<void> {
    if (loading.value || loadingMore.value || seeking.value) {
        return
    }
    const offset = Math.max(0, Math.floor(targetIndex / PAGE_SIZE) * PAGE_SIZE)
    if (adjacent && cursor.value !== null && offset <= startIndex.value + tags.value.length) {
        await loadMore()
        return
    }
    if (offset === startIndex.value) {
        return
    }
    seeking.value = true
    error.value = null
    try {
        const page = await listPixivTags({
            offset,
            limit: PAGE_SIZE,
            ...(search.value.trim() ? { search: search.value.trim() } : {}),
        })
        if (page.items.length === 0) {
            startIndex.value = 0
            await load()
            return
        }
        tags.value = page.items
        total.value = page.total
        startIndex.value = offset
        cursor.value = page.nextCursor
        void hydrateIcons()
    } catch (caught) {
        error.value = describeIpcError(caught, t('common.error'))
    } finally {
        seeking.value = false
    }
}

/**
 * 数据变化时增量刷新第一页标签。
 *
 * 新标签插到头部，已加载标签原位更新；不清空列表、不动游标，滚动位置保持不变。
 *
 * @returns 无
 */
async function refreshLatest(): Promise<void> {
    if (loading.value || loadingMore.value || seeking.value) {
        return
    }
    if (tags.value.length === 0) {
        await load()
        return
    }
    if (startIndex.value > 0) {
        try {
            const page = await listPixivTags({
                offset: startIndex.value,
                limit: PAGE_SIZE,
                ...(search.value.trim() ? { search: search.value.trim() } : {}),
            })
            tags.value = page.items
            total.value = page.total
            cursor.value = page.nextCursor
            void hydrateIcons()
        } catch {
            // 窗口刷新失败静默：当前页继续可用，下一次数据变化再试。
        }
        return
    }
    try {
        const page = await listPixivTags({
            limit: PAGE_SIZE,
            ...(search.value.trim() ? { search: search.value.trim() } : {}),
        })
        tags.value = mergeIncrementalItems(tags.value, page.items, {
            keyOf: (entry) => entry.tag,
        })
        total.value = page.total
        void hydrateIcons()
    } catch {
        // 增量刷新失败静默：已加载标签继续可用，下一次数据变化再试。
    }
}

/**
 * 搜索输入：250ms 防抖后重读第一页。
 *
 * @returns 无
 */
function onSearchInput(): void {
    if (searchTimer !== undefined) {
        window.clearTimeout(searchTimer)
    }
    searchTimer = window.setTimeout(() => {
        searchTimer = undefined
        void load()
    }, 250)
}

onMounted(() => {
    void load()
})

watch(
    () => props.revision,
    () => {
        void refreshLatest()
    },
)

// 登录后从离线恢复：列表还在时也要重新补之前跳过的标签图标。
watch(offline, (value) => {
    if (!value) {
        restartIcons()
    }
})

onBeforeUnmount(() => {
    iconGeneration += 1
    iconLoopRunning = false
    if (searchTimer !== undefined) {
        window.clearTimeout(searchTimer)
    }
})
</script>

<template>
    <section
        v-px-scrollbar
        :ref="setScrollElement"
        class="pixiv-tags"
        :aria-label="t('pixiv.section.tags')"
        @scroll.passive="handleScroll"
    >
        <header class="pixiv-tags__head">
            <div class="pixiv-tags__titles">
                <span class="pixiv-tags__title-icon" aria-hidden="true">
                    <PxIcon name="tag" :size="20" />
                </span>
                <div class="pixiv-tags__titles-text">
                    <h2 class="pixiv-tags__title">{{ t('pixiv.section.tags') }}</h2>
                    <p class="pixiv-tags__hint">{{ t('pixiv.tags.total', { count: total }) }}</p>
                </div>
            </div>
            <div class="pixiv-tags__actions">
                <div class="pixiv-tags__search">
                    <PxIcon class="pixiv-tags__search-icon" name="search" :size="16" />
                    <PxInput
                        v-model="search"
                        :placeholder="t('pixiv.filter.tagSearch')"
                        @keydown.enter="load"
                        @update:model-value="onSearchInput"
                    />
                </div>
                <PxIconButton
                    :label="t('common.refresh')"
                    :loading="loading"
                    :disabled="loading"
                    @click="load"
                >
                    <PxIcon name="refresh" :size="16" />
                </PxIconButton>
            </div>
        </header>

        <PxStatePanel
            v-if="error && tags.length === 0"
            :retry-text="t('common.retry')"
            tone="error"
            :title="t('common.error')"
            :message="error"
            @retry="load"
        />
        <PxStatePanel v-else-if="loading" tone="loading" :title="t('common.loading')" />

        <div v-else-if="tags.length === 0" class="pixiv-tags__empty">
            <PxEmpty icon="tag" :description="t('pixiv.filter.tagsEmpty')" />
        </div>

        <template v-else>
            <div ref="gridRef" class="pixiv-tags__window" :style="windowStyle">
                <div class="pixiv-tags__grid" :style="gridStyle">
                    <button
                        v-for="entry in visibleTags"
                        :key="entry.tag"
                        type="button"
                        class="pixiv-tag-card"
                        :title="entry.translatedName || entry.tag"
                        @click="emit('select', entry.tag)"
                    >
                        <span class="pixiv-tag-card__cover">
                            <PixivRemoteThumb
                                :local-url="entry.coverLocalUrl"
                                :remote-url="entry.coverRemoteUrl"
                                usage="cover"
                                :show-ring="false"
                            >
                                <template #fallback>
                                    <PxIcon name="tag" :size="20" />
                                </template>
                            </PixivRemoteThumb>
                            <span class="pixiv-tag-card__count">
                                {{ t('pixiv.filter.works', { count: entry.works }) }}
                            </span>
                        </span>
                        <span class="pixiv-tag-card__body">
                            <span class="pixiv-tag-card__name">{{ entry.tag }}</span>
                            <span v-if="entry.translatedName" class="pixiv-tag-card__translated">
                                {{ entry.translatedName }}
                            </span>
                        </span>
                    </button>
                </div>
            </div>
            <div v-if="hasMore" class="pixiv-tags__more">
                <PxButton :loading="loadingMore" @click="loadMore">
                    {{ t('pixiv.filter.more') }}
                </PxButton>
            </div>
        </template>
    </section>
</template>

<style scoped>
.pixiv-tags {
    display: flex;
    flex: 1;
    min-height: 0;
    flex-direction: column;
    gap: var(--px-space-16);
    padding: 0 var(--px-page-gutter) var(--px-page-gutter);
    overflow-y: auto;
}

/* 页头：图标标题 + 同一行的搜索框与刷新，控件统一 40px 高。 */
.pixiv-tags__head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--px-space-12);
}

.pixiv-tags__titles {
    display: flex;
    min-width: 0;
    align-items: center;
    gap: var(--px-space-12);
}

.pixiv-tags__title-icon {
    display: inline-flex;
    width: var(--px-control-h-md);
    height: var(--px-control-h-md);
    flex: 0 0 auto;
    align-items: center;
    justify-content: center;
    border-radius: var(--px-radius-12);
    background: color-mix(in srgb, var(--px-color-pixiv-brand) 12%, transparent);
    color: var(--px-color-pixiv-brand);
}

.pixiv-tags__titles-text {
    min-width: 0;
}

.pixiv-tags__title {
    margin: 0;
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-18);
    font-weight: var(--px-font-weight-bold);
    letter-spacing: var(--px-tracking-tight);
    line-height: var(--px-line-height-tight);
}

.pixiv-tags__hint {
    margin: var(--px-space-2) 0 0;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-tight);
}

.pixiv-tags__actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--px-space-8);
}

.pixiv-tags__search {
    position: relative;
    display: flex;
    width: min(240px, 60vw);
    align-items: center;
}

.pixiv-tags__search-icon {
    position: absolute;
    z-index: 1;
    inset-inline-start: var(--px-space-12);
    color: var(--px-color-text-3);
    pointer-events: none;
}

.pixiv-tags__search :deep(.ant-input) {
    padding-inline-start: var(--px-space-32);
    border-radius: var(--px-radius-12);
}

.pixiv-tags__grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(176px, 1fr));
    gap: var(--px-space-12);
}

/* 标签卡：固定高度封面 + 两行文字；统计数字做成封面角标，避免卡片底部留白。 */
.pixiv-tag-card {
    display: flex;
    height: 100%;
    min-width: 0;
    flex-direction: column;
    gap: var(--px-space-8);
    padding: 10px;
    overflow: hidden;
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-16);
    background: var(--px-color-bg-1);
    color: var(--px-color-text-1);
    cursor: pointer;
    text-align: start;
    transition:
        border-color var(--px-motion-fast) var(--px-ease-standard),
        box-shadow var(--px-motion-fast) var(--px-ease-standard);
}

.pixiv-tag-card:hover {
    border-color: color-mix(in srgb, var(--px-color-brand) 35%, transparent);
    box-shadow: var(--px-shadow-1);
}

.pixiv-tag-card:focus-visible {
    outline: none;
    box-shadow: var(--px-focus-ring);
}

.pixiv-tag-card__cover {
    position: relative;
    display: flex;
    width: 100%;
    height: 96px;
    flex: 0 0 96px;
    align-items: center;
    justify-content: center;
    overflow: hidden;
    border-radius: var(--px-radius-12);
    background: var(--px-color-bg-2);
    color: var(--px-color-text-3);
}

.pixiv-tag-card__count {
    position: absolute;
    padding: 0 var(--px-space-8);
    border-radius: var(--px-radius-full);
    background: var(--px-material-solid-bg);
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-11);
    font-variant-numeric: tabular-nums;
    line-height: 18px;
    inset-block-end: var(--px-space-8);
    inset-inline-end: var(--px-space-8);
}

.pixiv-tag-card__body {
    display: flex;
    min-width: 0;
    flex-direction: column;
    gap: var(--px-space-2);
    padding-inline: var(--px-space-2);
}

.pixiv-tag-card__name {
    max-width: 100%;
    overflow: hidden;
    font-size: var(--px-font-size-14);
    font-weight: var(--px-font-weight-medium);
    line-height: 20px;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.pixiv-tag-card__translated {
    max-width: 100%;
    overflow: hidden;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: 18px;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.pixiv-tags__more {
    display: flex;
    justify-content: center;
    padding-block: var(--px-space-8);
}

.pixiv-tags__empty {
    display: flex;
    flex: 1;
    align-items: center;
    justify-content: center;
}
</style>
