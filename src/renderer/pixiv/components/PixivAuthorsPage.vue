<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import type { PixivAuthorSummary } from '../../contracts'
import type { PixivUserPage } from '../../contracts'
import PxButton from '../../design-system/components/PxButton.vue'
import PxEmpty from '../../design-system/components/PxEmpty.vue'
import PxIcon from '../../design-system/components/PxIcon.vue'
import PxInput from '../../design-system/components/PxInput.vue'
import PxStatePanel from '../../design-system/components/PxStatePanel.vue'
import PixivAvatar from './PixivAvatar.vue'
import PixivRemoteThumb from './PixivRemoteThumb.vue'
import { listPixivAuthors, searchPixivUsers } from '../api/pixiv'
import { t } from '../../util/i18n'
import { describeIpcError } from '../../util/ipc-error'
import { useInfiniteScroll } from '../lib/use-infinite-scroll'
import { mergeIncrementalItems } from '../lib/pixiv-merge'
import { pixivAuthorGridMetrics } from '../lib/pixiv-virtual/grid-window'
import { usePixivFixedGrid } from '../lib/pixiv-virtual/use-pixiv-fixed-grid'

/** 组件属性。 */
const props = defineProps<{
    /** 外部刷新信号 */
    revision: number
    /** 数据来源：本地作者只显示本地代表图，在线模式可回源头像 */
    source: 'local' | 'online'
}>()

/** 单页作者条数：后端契约上限 200，取 120。 */
const PAGE_SIZE = 120

/** 组件事件。 */
const emit = defineEmits<{
    /** 打开作者详情 */
    select: [author: { userId: string; userName: string; online: boolean }]
}>()

/** 作者列表。 */
const authors = ref<PixivAuthorSummary[]>([])
/** 完整总数。 */
const total = ref(0)
/** 已加载窗口在完整列表中的起点。 */
const startIndex = ref(0)
/** 下一页游标。 */
const cursor = ref<string | null>(null)
/** 加载中。 */
const loading = ref(true)
/** 追加中。 */
const loadingMore = ref(false)
/** 失败文案。 */
const error = ref<string | null>(null)
/** 按 offset 替换窗口中。 */
const seeking = ref(false)

/** 是否还有下一页。 */
const hasMore = computed<boolean>(() => cursor.value !== null)

/** 画师搜索关键词。 */
const searchWord = ref('')
/** 画师搜索进行中。 */
const searchBusy = ref(false)
/** 画师搜索结果；非空时覆盖本地作者列表。 */
const searchResults = ref<PixivUserPage['items']>([])

/** 是否处于搜索结果模式；此时隐藏本地列表，也不再触底加载。 */
const searchMode = computed<boolean>(() => searchResults.value.length > 0)

/**
 * 是否允许自动触底加载。
 *
 * 加载中、没有下一页、已出错或处于搜索结果模式时必须返回 false，
 * 避免滚动事件重复请求本地作者列表。
 *
 * @returns 可以加载时为 true
 */
function canAutoLoad(): boolean {
    return (
        !loading.value &&
        !loadingMore.value &&
        !seeking.value &&
        !searchMode.value &&
        error.value === null &&
        cursor.value !== null &&
        startIndex.value + authors.value.length >= total.value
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

/** 作者网格根节点：虚拟窗口的占位容器，宽度变化时据此重算列数。 */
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
    count: () => authors.value.length,
    total: () => total.value,
    startIndex: () => startIndex.value,
    metrics: pixivAuthorGridMetrics,
    onWindowRequest: requestWindow,
})

/** 当前窗口内需要渲染的作者。 */
const visibleAuthors = computed<PixivAuthorSummary[]>(() =>
    authors.value.slice(range.value.startIndex, range.value.endIndex),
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
}

/**
 * 重置已加载窗口与滚动位置。
 *
 * 刷新、重试与搜索都会回到完整列表顶部，避免旧窗口起点影响新结果。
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
 * 搜索上游画师。
 *
 * @returns 无
 */
async function runSearch(): Promise<void> {
    const word = searchWord.value.trim()
    resetWindow()
    if (word === '') {
        searchResults.value = []
        return
    }
    searchBusy.value = true
    try {
        searchResults.value = (await searchPixivUsers(word, { limit: 24 })).items
    } catch {
        searchResults.value = []
    } finally {
        searchBusy.value = false
    }
}

/**
 * 读取第一页作者。
 *
 * @returns 无
 */
async function load(): Promise<void> {
    resetWindow()
    loading.value = true
    error.value = null
    try {
        const page = await listPixivAuthors({ limit: PAGE_SIZE })
        authors.value = page.items
        total.value = page.total
        cursor.value = page.nextCursor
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
        const page = await listPixivAuthors({ cursor: cursor.value, limit: PAGE_SIZE })
        authors.value = [...authors.value, ...page.items]
        total.value = page.total
        cursor.value = page.nextCursor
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
    if (loading.value || loadingMore.value || seeking.value || searchMode.value) {
        return
    }
    const offset = Math.max(0, Math.floor(targetIndex / PAGE_SIZE) * PAGE_SIZE)
    if (adjacent && cursor.value !== null && offset <= startIndex.value + authors.value.length) {
        await loadMore()
        return
    }
    if (offset === startIndex.value) {
        return
    }
    seeking.value = true
    error.value = null
    try {
        const page = await listPixivAuthors({ offset, limit: PAGE_SIZE })
        if (page.items.length === 0) {
            startIndex.value = 0
            await load()
            return
        }
        authors.value = page.items
        total.value = page.total
        startIndex.value = offset
        cursor.value = page.nextCursor
    } catch (caught) {
        error.value = describeIpcError(caught, t('common.error'))
    } finally {
        seeking.value = false
    }
}

/**
 * 数据变化时增量刷新第一页作者。
 *
 * 新作者插到头部，已加载作者原位更新；不清空列表、不动游标，滚动位置保持不变。
 *
 * @returns 无
 */
async function refreshLatest(): Promise<void> {
    if (loading.value || loadingMore.value || seeking.value) {
        return
    }
    if (authors.value.length === 0) {
        await load()
        return
    }
    if (startIndex.value > 0) {
        try {
            const page = await listPixivAuthors({ offset: startIndex.value, limit: PAGE_SIZE })
            authors.value = page.items
            total.value = page.total
            cursor.value = page.nextCursor
        } catch {
            // 窗口刷新失败静默：当前页继续可用，下一次数据变化再试。
        }
        return
    }
    try {
        const page = await listPixivAuthors({ limit: PAGE_SIZE })
        authors.value = mergeIncrementalItems(authors.value, page.items, {
            keyOf: (author) => author.userId,
        })
        total.value = page.total
    } catch {
        // 增量刷新失败静默：已加载作者继续可用，下一次数据变化再试。
    }
}

/**
 * 头像回退字符：昵称首字。
 *
 * @param name 昵称
 * @returns 一个字符
 */
function initial(name: string): string {
    return name.trim().slice(0, 1).toUpperCase()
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
</script>

<template>
    <section
        v-px-scrollbar
        :ref="setScrollElement"
        class="pixiv-authors"
        :aria-label="t('pixiv.section.authors')"
        @scroll.passive="handleScroll"
    >
        <header class="pixiv-authors__head">
            <div>
                <h2 class="pixiv-authors__title">{{ t('pixiv.section.authors') }}</h2>
                <p class="pixiv-authors__hint">
                    {{ t('pixiv.authors.total', { count: total }) }}
                </p>
            </div>
            <PxButton size="small" :loading="loading" @click="load">
                {{ t('common.refresh') }}
            </PxButton>
        </header>

        <div class="pixiv-authors__search">
            <PxInput
                v-model="searchWord"
                :placeholder="t('pixiv.authors.searchPlaceholder')"
                @keydown.enter="runSearch"
            />
            <PxButton size="small" :loading="searchBusy" @click="runSearch">
                {{ t('pixiv.authors.search') }}
            </PxButton>
        </div>

        <div v-if="searchResults.length > 0" class="pixiv-authors__grid">
            <button
                v-for="user in searchResults"
                :key="user.userId"
                type="button"
                class="pixiv-author-card"
                :title="user.userName"
                @click="
                    emit('select', { userId: user.userId, userName: user.userName, online: true })
                "
            >
                <span class="pixiv-author-card__avatar">
                    <PixivAvatar
                        :url="user.avatarUrl"
                        :name="user.userName"
                        fallback-class="pixiv-author-card__initial"
                    />
                </span>
                <span class="pixiv-author-card__name">{{ user.userName }}</span>
                <span v-if="user.account" class="pixiv-author-card__meta">@{{ user.account }}</span>
            </button>
        </div>
        <template v-else>
            <PxStatePanel
                v-if="error && authors.length === 0"
                :retry-text="t('common.retry')"
                tone="error"
                :title="t('common.error')"
                :message="error"
                @retry="load"
            />
            <PxStatePanel v-else-if="loading" tone="loading" :title="t('common.loading')" />

            <div v-else-if="authors.length === 0" class="pixiv-authors__empty">
                <PxEmpty icon="picture" :description="t('pixiv.authors.empty')" />
            </div>

            <div v-else ref="gridRef" class="pixiv-authors__window" :style="windowStyle">
                <div class="pixiv-authors__grid" :style="gridStyle">
                    <button
                        v-for="author in visibleAuthors"
                        :key="author.userId"
                        type="button"
                        class="pixiv-author-card"
                        :title="author.userName"
                        @click="
                            emit('select', {
                                userId: author.userId,
                                userName: author.userName,
                                online: author.online,
                            })
                        "
                    >
                        <span class="pixiv-author-card__avatar">
                            <PixivRemoteThumb
                                :local-url="author.avatarLocalUrl"
                                :remote-url="author.avatarUrl"
                                usage="avatar"
                                :retry-label="t('pixiv.thumb.retry')"
                            >
                                <template #fallback>
                                    <span
                                        v-if="initial(author.userName)"
                                        class="pixiv-author-card__initial"
                                    >
                                        {{ initial(author.userName) }}
                                    </span>
                                    <PxIcon v-else name="album" :size="20" />
                                </template>
                            </PixivRemoteThumb>
                        </span>
                        <span class="pixiv-author-card__name">{{ author.userName }}</span>
                        <span class="pixiv-author-card__meta">
                            {{ t('pixiv.filter.works', { count: author.works }) }}
                            &middot;
                            {{ t('pixiv.filter.pages', { count: author.localPages }) }}
                        </span>
                        <span v-if="!author.online" class="pixiv-author-card__badge">
                            {{ t('pixiv.filter.localOnly') }}
                        </span>
                    </button>
                </div>
            </div>
            <div v-if="hasMore" class="pixiv-authors__more">
                <PxButton size="small" :loading="loadingMore" @click="loadMore">
                    {{ t('pixiv.filter.more') }}
                </PxButton>
            </div>
        </template>
    </section>
</template>

<style scoped>
.pixiv-authors {
    display: flex;
    flex: 1;
    min-height: 0;
    flex-direction: column;
    gap: var(--px-space-16);
    /* 滚动宿主占满整行，细滚动条贴住窗口右缘；内容按页面 gutter 内缩。 */
    padding: var(--px-space-12) var(--px-page-gutter) var(--px-page-gutter);
    overflow-y: auto;
}

.pixiv-authors__head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: var(--px-space-16);
}

.pixiv-authors__title {
    margin: 0;
    font-size: var(--px-font-size-22);
    font-weight: var(--px-font-weight-bold);
}

.pixiv-authors__hint {
    margin: var(--px-space-4) 0 0;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
}

.pixiv-authors__search {
    display: flex;
    align-items: center;
    gap: var(--px-space-8);
    max-width: 420px;
}

.pixiv-authors__grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(180px, 1fr));
    gap: var(--px-space-12);
}

.pixiv-author-card {
    position: relative;
    /* 长列表的浏览器级窗口化：屏外卡片跳过布局与绘制，滚动到附近再还原。 */
    content-visibility: auto;
    contain-intrinsic-size: auto 220px;
    display: flex;
    align-items: center;
    flex-direction: column;
    gap: var(--px-space-8);
    padding: var(--px-space-16);
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-16);
    background: var(--px-color-bg-1);
    color: var(--px-color-text-1);
    cursor: pointer;
    text-align: center;
    transition: border-color var(--px-motion-fast) var(--px-ease-standard);
}

.pixiv-author-card:hover {
    border-color: var(--px-color-brand);
}

.pixiv-author-card__avatar {
    position: relative;
    display: flex;
    width: 64px;
    height: 64px;
    align-items: center;
    justify-content: center;
    margin-bottom: var(--px-space-4);
    border-radius: var(--px-radius-full);
    background: var(--px-color-bg-2);
    color: var(--px-color-text-3);
    overflow: hidden;
}

.pixiv-author-card__initial {
    font-size: var(--px-font-size-22);
    font-weight: var(--px-font-weight-bold);
}

.pixiv-author-card__name {
    max-width: 100%;
    overflow: hidden;
    font-size: var(--px-font-size-14);
    font-weight: var(--px-font-weight-medium);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.pixiv-author-card__meta {
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
}

.pixiv-author-card__badge {
    padding: 0 var(--px-space-8);
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-full);
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-11);
}

.pixiv-authors__more {
    display: flex;
    justify-content: center;
    padding-block: var(--px-space-8);
}

.pixiv-authors__empty {
    display: flex;
    flex: 1;
    align-items: center;
    justify-content: center;
}
</style>
