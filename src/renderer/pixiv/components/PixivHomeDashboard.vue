<script setup lang="ts">
import { computed, onActivated, onBeforeUnmount, onDeactivated, reactive, ref, watch } from 'vue'
import type {
    PixivOnlineWork,
    PixivOverview,
    PixivUserBrief,
    PixivWorkSummary,
} from '../../contracts'
import PxIcon from '../../design-system/components/PxIcon.vue'
import PixivAvatar from './PixivAvatar.vue'
import PixivRemoteThumb from './PixivRemoteThumb.vue'
import PixivSyncCard from './PixivSyncCard.vue'
import {
    getPixivOverview,
    listPixivFeed,
    listPixivRecommendedUsers,
    listPixivTags,
    listPixivTrendingTags,
    listPixivWorks,
} from '../api/pixiv'
import { t } from '../../util/i18n'
import { describeIpcError } from '../../util/ipc-error'

/** 首页图片卡片最多展示的封面数：横向滚动一行放更多小缩略图。 */
const HOME_COVER_LIMIT = 12
/** 推荐用户卡片最多展示的用户数：保持列表紧凑。 */
const HOME_USER_LIMIT = 6

/**
 * Pixiv 首页：APP 风格的统一入口与卡片流。
 *
 * 不再区分本地 / 在线模式：顶部是五个快捷入口（本地作品 / 图片 / 作者 / 标签与在线图库），
 * 下方以大屏两列、小屏单列的瀑布流聚合推荐作品、推荐用户、已关注用户的作品（在线）
 * 与最新图片、热门标签（本地）。本地数据先读本地关联相册与缓存，缺失时再按在线数据兜底；
 * 在线结果沿用主进程缓存，本地为空或失败时才请求上游。图片卡片最多展示三个封面，保持紧凑。
 */
const props = defineProps<{
    /** 引擎是否就绪 */
    ready: boolean
    /** 外部刷新信号 */
    revision: number
    /** 在线能力：已登录 Pixiv 时可展示在线卡片 */
    configured: boolean
}>()

/** 组件事件。 */
const emit = defineEmits<{
    /** 打开本地作品 / 作者 / 标签列表 */
    navigate: [section: 'works' | 'authors' | 'tags']
    /** 打开在线图库（推荐流） */
    online: []
    /** 打开本地作品：带上同一分段的队列与下标，供查看器前后切换 */
    'open-work': [work: PixivWorkSummary, queue: PixivWorkSummary[], index: number]
    /** 打开在线作品：带上同一分段的队列与下标，供查看器前后切换 */
    'open-online': [work: PixivOnlineWork, queue: PixivOnlineWork[], index: number]
    /** 打开作者页 */
    'open-author': [target: { userId: string; userName: string; online: boolean }]
    /** 打开标签页 */
    'open-tag': [target: { tag: string; online: boolean }]
}>()

/** 卡片流里的一张作品卡：本地与在线兜底共用一份渲染结构。 */
interface HomeWorkCard {
    /** 列表键 */
    readonly key: string
    /** 作品号 */
    readonly illustId: string
    /** 标题 */
    readonly title: string
    /** 作者昵称 */
    readonly userName: string
    /** 本地签名封面 */
    readonly localUrl: string | null
    /** 上游封面原始地址 */
    readonly remoteUrl: string | null
    /** 本地作品原文；在线卡为空 */
    readonly work: PixivWorkSummary | null
    /** 在线作品原文；本地卡为空 */
    readonly onlineWork: PixivOnlineWork | null
}

/** 卡片流里的一枚标签。 */
interface HomeTagItem {
    /** 标签原文 */
    readonly tag: string
    /** 译名 */
    readonly translatedName: string
    /** 含该标签的作品数；在线兜底时为 null */
    readonly count: number | null
    /** 是否来自在线热词兜底 */
    readonly online: boolean
}

/** 单个分段的加载状态。 */
interface SectionState<T> {
    /** 已读到的条目 */
    items: T[]
    /** 是否仍在读取 */
    pending: boolean
    /** 读取失败文案 */
    error: string | null
}

/** 顶部快捷入口。 */
interface HomeEntryItem {
    /** 入口键 */
    readonly key: string
    /** 图标名 */
    readonly icon: 'picture' | 'star-filled' | 'tag' | null
    /** 入口文案 */
    readonly label: string
    /** 数量文案；null 表示右侧显示箭头（在线图库） */
    readonly value: string | null
    /** 是否仍在读取数量 */
    readonly pending: boolean
    /** 点击动作 */
    readonly run: () => void
}

/** 本地统计。 */
const overview = ref<PixivOverview | null>(null)
/** 统计读取中。 */
const overviewPending = ref(true)

/** 最新图片（本地优先，空则在线兜底）。 */
const latest = reactive<SectionState<HomeWorkCard>>({ items: [], pending: true, error: null })
/** 热门标签（本地优先，空则在线热词兜底）。 */
const hotTags = reactive<SectionState<HomeTagItem>>({ items: [], pending: true, error: null })
/** 推荐作品（在线）。 */
const recommendWorks = reactive<SectionState<HomeWorkCard>>({
    items: [],
    pending: true,
    error: null,
})
/** 推荐用户（在线）。 */
const recommendUsers = reactive<SectionState<PixivUserBrief>>({
    items: [],
    pending: true,
    error: null,
})
/** 已关注用户的作品（在线）。 */
const followWorks = reactive<SectionState<HomeWorkCard>>({ items: [], pending: true, error: null })

/** 是否已发起过首屏读取。 */
let started = false
/** 组件是否已卸载。 */
let disposed = false
/** 加载代次：刷新或卸载后，迟到结果直接丢弃。 */
let generation = 0
/** 首页是否处于激活状态；被 KeepAlive 缓存但不可见时为 false。 */
let isActive = true
/** 不可见期间收到过刷新信号：重新激活时再统一重载。 */
let reloadOnActivate = false

/**
 * 判断一次异步读取是否仍然有效。
 *
 * @param token 发起读取时的代次
 * @returns 代次未变且组件未卸载时为 true
 */
function isCurrent(token: number): boolean {
    return !disposed && token === generation
}

/**
 * 把本地作品摘要映射成卡片。
 *
 * @param work 本地作品摘要
 * @returns 首页作品卡
 */
function localCard(work: PixivWorkSummary): HomeWorkCard {
    return {
        key: 'local:' + work.illustId,
        illustId: work.illustId,
        title: work.title,
        userName: work.userName,
        localUrl: work.coverThumbUrl,
        remoteUrl: work.remoteThumbUrl,
        work,
        onlineWork: null,
    }
}

/**
 * 把在线作品映射成卡片。
 *
 * @param work 在线作品
 * @returns 首页作品卡
 */
function onlineCard(work: PixivOnlineWork): HomeWorkCard {
    return {
        key: 'online:' + work.illustId,
        illustId: work.illustId,
        title: work.title,
        userName: work.userName,
        localUrl: null,
        remoteUrl: work.thumbUrl,
        work: null,
        onlineWork: work,
    }
}

/**
 * 读取本地统计。
 *
 * @param token 读取代次
 * @returns 无
 */
async function loadOverview(token: number): Promise<void> {
    overviewPending.value = true
    try {
        const next = await getPixivOverview()
        if (isCurrent(token)) {
            overview.value = next
        }
    } catch {
        // 统计失败时顶部显示占位符，不影响下方卡片流。
        if (isCurrent(token)) {
            overview.value = null
        }
    } finally {
        if (isCurrent(token)) {
            overviewPending.value = false
        }
    }
}

/**
 * 读取最新图片：本地关联相册优先，读不到或为空时用在线最新兜底。
 *
 * @param token 读取代次
 * @returns 无
 */
async function loadLatest(token: number): Promise<void> {
    latest.pending = true
    latest.error = null
    try {
        let cards: HomeWorkCard[] = []
        let localError: string | null = null
        try {
            const page = await listPixivWorks({
                limit: HOME_COVER_LIMIT,
                sort: 'updated',
                direction: 'desc',
            })
            if (!isCurrent(token)) {
                return
            }
            cards = page.items.slice(0, HOME_COVER_LIMIT).map(localCard)
        } catch (caught) {
            if (!isCurrent(token)) {
                return
            }
            localError = describeIpcError(caught, t('pixiv.home.loadFailed'))
        }
        if (cards.length === 0 && props.configured) {
            try {
                const page = await listPixivFeed('new', { limit: HOME_COVER_LIMIT })
                if (!isCurrent(token)) {
                    return
                }
                cards = page.items.slice(0, HOME_COVER_LIMIT).map(onlineCard)
            } catch {
                // 在线兜底失败时保留本地错误信息；没有本地错误则显示空态。
            }
        }
        if (!isCurrent(token)) {
            return
        }
        latest.items = cards
        latest.error = cards.length === 0 ? localError : null
    } finally {
        if (isCurrent(token)) {
            latest.pending = false
        }
    }
}

/**
 * 读取热门标签：本地按作品数排序的标签优先，空时用在线热词兜底。
 *
 * @param token 读取代次
 * @returns 无
 */
async function loadHotTags(token: number): Promise<void> {
    hotTags.pending = true
    hotTags.error = null
    try {
        let items: HomeTagItem[] = []
        let localError: string | null = null
        try {
            const page = await listPixivTags({ limit: 12 })
            if (!isCurrent(token)) {
                return
            }
            items = page.items.map((tag) => ({
                tag: tag.tag,
                translatedName: tag.translatedName,
                count: tag.works,
                online: false,
            }))
        } catch (caught) {
            if (!isCurrent(token)) {
                return
            }
            localError = describeIpcError(caught, t('pixiv.home.loadFailed'))
        }
        if (items.length === 0 && props.configured) {
            try {
                const page = await listPixivTrendingTags()
                if (!isCurrent(token)) {
                    return
                }
                items = page.items.map((tag) => ({
                    tag: tag.tag,
                    translatedName: tag.translatedName,
                    count: null,
                    online: true,
                }))
            } catch {
                // 在线兜底失败时保留本地错误信息；没有本地错误则显示空态。
            }
        }
        if (!isCurrent(token)) {
            return
        }
        hotTags.items = items
        hotTags.error = items.length === 0 ? localError : null
    } finally {
        if (isCurrent(token)) {
            hotTags.pending = false
        }
    }
}

/**
 * 读取推荐作品（在线）。
 *
 * @param token 读取代次
 * @returns 无
 */
async function loadRecommendWorks(token: number): Promise<void> {
    recommendWorks.pending = true
    recommendWorks.error = null
    try {
        const page = await listPixivFeed('recommend', { limit: HOME_COVER_LIMIT })
        if (!isCurrent(token)) {
            return
        }
        recommendWorks.items = page.items.slice(0, HOME_COVER_LIMIT).map(onlineCard)
    } catch (caught) {
        if (isCurrent(token) && recommendWorks.items.length === 0) {
            recommendWorks.error = describeIpcError(caught, t('pixiv.home.loadFailed'))
        }
    } finally {
        if (isCurrent(token)) {
            recommendWorks.pending = false
        }
    }
}

/**
 * 读取已关注用户的作品（在线）。
 *
 * @param token 读取代次
 * @returns 无
 */
async function loadFollowWorks(token: number): Promise<void> {
    followWorks.pending = true
    followWorks.error = null
    try {
        const page = await listPixivFeed('follow', { limit: HOME_COVER_LIMIT })
        if (!isCurrent(token)) {
            return
        }
        followWorks.items = page.items.slice(0, HOME_COVER_LIMIT).map(onlineCard)
    } catch (caught) {
        if (isCurrent(token) && followWorks.items.length === 0) {
            followWorks.error = describeIpcError(caught, t('pixiv.home.loadFailed'))
        }
    } finally {
        if (isCurrent(token)) {
            followWorks.pending = false
        }
    }
}

/**
 * 读取推荐用户（在线）。
 *
 * @param token 读取代次
 * @returns 无
 */
async function loadRecommendedUsers(token: number): Promise<void> {
    recommendUsers.pending = true
    recommendUsers.error = null
    try {
        const page = await listPixivRecommendedUsers({ limit: HOME_USER_LIMIT })
        if (!isCurrent(token)) {
            return
        }
        recommendUsers.items = page.items.slice(0, HOME_USER_LIMIT)
    } catch (caught) {
        if (isCurrent(token) && recommendUsers.items.length === 0) {
            recommendUsers.error = describeIpcError(caught, t('pixiv.home.loadFailed'))
        }
    } finally {
        if (isCurrent(token)) {
            recommendUsers.pending = false
        }
    }
}

/**
 * 清空在线卡片：离线态下不保留登录时的旧在线内容。
 *
 * @returns 无
 */
function resetOnline(): void {
    for (const state of [recommendWorks, recommendUsers, followWorks]) {
        state.items = []
        state.error = null
        state.pending = false
    }
}

/**
 * 读取首屏全部分段。各分段独立失败，互不阻塞。
 *
 * @returns 无
 */
function loadAll(): void {
    if (!props.ready || disposed) {
        return
    }
    started = true
    const token = ++generation
    void loadOverview(token)
    void loadLatest(token)
    void loadHotTags(token)
    if (props.configured) {
        void loadRecommendWorks(token)
        void loadFollowWorks(token)
        void loadRecommendedUsers(token)
    } else {
        resetOnline()
    }
}

/** 重试首屏所有分段。 */
function retry(): void {
    loadAll()
}

/** 顶部入口：本地统计与在线图库。 */
const entries = computed<HomeEntryItem[]>(() => {
    const current = overview.value
    const count = (select: (value: PixivOverview) => number): string =>
        current === null ? '—' : String(select(current))
    return [
        {
            key: 'works',
            icon: 'picture',
            label: t('pixiv.home.localWorks'),
            value: count((value) => value.works.local),
            pending: overviewPending.value,
            run: () => emit('navigate', 'works'),
        },
        {
            key: 'authors',
            icon: 'star-filled',
            label: t('pixiv.home.localAuthors'),
            value: count((value) => value.authors.local),
            pending: overviewPending.value,
            run: () => emit('navigate', 'authors'),
        },
        {
            key: 'tags',
            icon: 'tag',
            label: t('pixiv.home.localTags'),
            value: count((value) => value.tags.local),
            pending: overviewPending.value,
            run: () => emit('navigate', 'tags'),
        },
        {
            key: 'online',
            // 推荐作品入口不套方形图标底，用 Internet 地球图标代替箭头指示。
            icon: null,
            label: t('pixiv.home.onlineGallery'),
            value: null,
            pending: false,
            run: () => emit('online'),
        },
    ]
})

/**
 * 点击作品卡：按卡片来源发出本地或在线打开事件，并带上同分段队列供查看器切换。
 *
 * @param card 被点击的卡片
 * @param list 该分段当前展示的全部卡片
 * @returns 无
 */
function onWorkClick(card: HomeWorkCard, list: readonly HomeWorkCard[]): void {
    if (card.work) {
        const works = list.flatMap((item) => (item.work ? [item.work] : []))
        const index = Math.max(
            0,
            works.findIndex((item) => item.illustId === card.work?.illustId),
        )
        emit('open-work', card.work, works, index)
        return
    }
    if (card.onlineWork) {
        const works = list.flatMap((item) => (item.onlineWork ? [item.onlineWork] : []))
        const index = Math.max(
            0,
            works.findIndex((item) => item.illustId === card.onlineWork?.illustId),
        )
        emit('open-online', card.onlineWork, works, index)
    }
}

/**
 * 点击推荐用户：打开作者页。
 *
 * @param user 用户摘要
 * @returns 无
 */
function onUserClick(user: PixivUserBrief): void {
    emit('open-author', { userId: user.userId, userName: user.userName, online: true })
}

/**
 * 点击热门标签：打开标签页并带回是否在线兜底。
 *
 * @param tag 标签条目
 * @returns 无
 */
function onTagClick(tag: HomeTagItem): void {
    emit('open-tag', { tag: tag.tag, online: tag.online })
}

// 就绪或数据刷新变化时重读首屏；未就绪时作废在途请求。
watch(
    [() => props.ready, () => props.revision],
    ([ready]) => {
        if (!ready) {
            generation += 1
            started = false
            return
        }
        if (!isActive) {
            reloadOnActivate = true
            return
        }
        loadAll()
    },
    { immediate: true },
)

// 登录态变化后在线卡片可用性随之变化：重新读取首屏（本地分段会走轻量查询）。
watch(
    () => props.configured,
    () => {
        if (!started) {
            return
        }
        if (!isActive) {
            reloadOnActivate = true
            return
        }
        loadAll()
    },
)

onDeactivated(() => {
    isActive = false
})

onActivated(() => {
    if (isActive) {
        return
    }
    isActive = true
    if (reloadOnActivate) {
        reloadOnActivate = false
        loadAll()
    }
})

onBeforeUnmount(() => {
    disposed = true
    generation += 1
})
</script>

<template>
    <section class="pixiv-home" :aria-label="t('pixiv.home.title')">
        <!-- 顶部入口：本地统计 + 推荐作品。 -->
        <div class="pixiv-home__entries" role="navigation" :aria-label="t('pixiv.home.quick')">
            <button
                v-for="entry in entries"
                :key="entry.key"
                type="button"
                class="pixiv-home__entry"
                :class="'pixiv-home__entry--' + entry.key"
                @click="entry.run()"
            >
                <span v-if="entry.icon !== null" class="pixiv-home__entry-icon" aria-hidden="true">
                    <PxIcon :name="entry.icon" :size="20" />
                </span>
                <span class="pixiv-home__entry-text">
                    <span class="pixiv-home__entry-label">{{ entry.label }}</span>
                    <span
                        v-if="entry.pending"
                        class="pixiv-home__entry-skeleton"
                        aria-hidden="true"
                    ></span>
                    <span v-else-if="entry.value !== null" class="pixiv-home__entry-value px-num">
                        {{ entry.value }}
                    </span>
                    <span v-else class="pixiv-home__entry-arrow" aria-hidden="true">
                        <PxIcon name="internet" :size="16" />
                    </span>
                </span>
            </button>
        </div>

        <div class="pixiv-home__layout">
            <div class="pixiv-home__column">
                <!-- 推荐作品（在线） -->
                <section
                    v-if="props.configured"
                    class="pixiv-home__panel"
                    :aria-label="t('pixiv.home.recommendedWorks')"
                >
                    <header class="pixiv-home__panel-head">
                        <h2 class="pixiv-home__panel-title">
                            <span class="pixiv-home__panel-icon" aria-hidden="true">
                                <PxIcon name="sparkle" :size="16" />
                            </span>
                            {{ t('pixiv.home.recommendedWorks') }}
                        </h2>
                    </header>
                    <div
                        v-if="recommendWorks.pending && recommendWorks.items.length === 0"
                        class="pixiv-home__covers"
                        aria-hidden="true"
                    >
                        <span
                            v-for="index in HOME_COVER_LIMIT"
                            :key="index"
                            class="pixiv-home__cover-skeleton"
                        ></span>
                    </div>
                    <p
                        v-else-if="recommendWorks.error && recommendWorks.items.length === 0"
                        class="pixiv-home__error"
                        role="alert"
                    >
                        {{ recommendWorks.error }}
                        <button type="button" class="pixiv-home__retry" @click="retry">
                            {{ t('common.retry') }}
                        </button>
                    </p>
                    <p v-else-if="recommendWorks.items.length === 0" class="pixiv-home__empty">
                        {{ t('pixiv.home.empty') }}
                    </p>
                    <div v-else v-px-scrollbar class="pixiv-home__covers">
                        <button
                            v-for="card in recommendWorks.items"
                            :key="card.key"
                            type="button"
                            class="pixiv-home__cover"
                            :title="card.title"
                            @click="onWorkClick(card, recommendWorks.items)"
                        >
                            <PixivRemoteThumb
                                :local-url="card.localUrl"
                                :remote-url="card.remoteUrl"
                                usage="cover"
                                :show-ring="false"
                                eager
                                :retry-label="t('pixiv.thumb.retry')"
                            >
                                <template #fallback>
                                    <PxIcon name="picture" :size="20" />
                                </template>
                            </PixivRemoteThumb>
                        </button>
                    </div>
                </section>

                <!-- 已关注用户的作品（在线） -->
                <section
                    v-if="props.configured"
                    class="pixiv-home__panel"
                    :aria-label="t('pixiv.home.followingWorks')"
                >
                    <header class="pixiv-home__panel-head">
                        <h2 class="pixiv-home__panel-title">
                            <span class="pixiv-home__panel-icon" aria-hidden="true">
                                <PxIcon name="star" :size="16" />
                            </span>
                            {{ t('pixiv.home.followingWorks') }}
                        </h2>
                    </header>
                    <div
                        v-if="followWorks.pending && followWorks.items.length === 0"
                        class="pixiv-home__covers"
                        aria-hidden="true"
                    >
                        <span
                            v-for="index in HOME_COVER_LIMIT"
                            :key="index"
                            class="pixiv-home__cover-skeleton"
                        ></span>
                    </div>
                    <p
                        v-else-if="followWorks.error && followWorks.items.length === 0"
                        class="pixiv-home__error"
                        role="alert"
                    >
                        {{ followWorks.error }}
                        <button type="button" class="pixiv-home__retry" @click="retry">
                            {{ t('common.retry') }}
                        </button>
                    </p>
                    <p v-else-if="followWorks.items.length === 0" class="pixiv-home__empty">
                        {{ t('pixiv.home.empty') }}
                    </p>
                    <div v-else v-px-scrollbar class="pixiv-home__covers">
                        <button
                            v-for="card in followWorks.items"
                            :key="card.key"
                            type="button"
                            class="pixiv-home__cover"
                            :title="card.title"
                            @click="onWorkClick(card, followWorks.items)"
                        >
                            <PixivRemoteThumb
                                :local-url="card.localUrl"
                                :remote-url="card.remoteUrl"
                                usage="cover"
                                :show-ring="false"
                                eager
                                :retry-label="t('pixiv.thumb.retry')"
                            >
                                <template #fallback>
                                    <PxIcon name="picture" :size="20" />
                                </template>
                            </PixivRemoteThumb>
                        </button>
                    </div>
                </section>

                <!-- 最新图片（本地优先，缺失回退在线） -->
                <section class="pixiv-home__panel" :aria-label="t('pixiv.home.latestLocal')">
                    <header class="pixiv-home__panel-head">
                        <h2 class="pixiv-home__panel-title">
                            <span class="pixiv-home__panel-icon" aria-hidden="true">
                                <PxIcon name="recent" :size="16" />
                            </span>
                            {{ t('pixiv.home.latestLocal') }}
                        </h2>
                    </header>
                    <div
                        v-if="latest.pending && latest.items.length === 0"
                        class="pixiv-home__covers"
                        aria-hidden="true"
                    >
                        <span
                            v-for="index in HOME_COVER_LIMIT"
                            :key="index"
                            class="pixiv-home__cover-skeleton"
                        ></span>
                    </div>
                    <p
                        v-else-if="latest.error && latest.items.length === 0"
                        class="pixiv-home__error"
                        role="alert"
                    >
                        {{ latest.error }}
                        <button type="button" class="pixiv-home__retry" @click="retry">
                            {{ t('common.retry') }}
                        </button>
                    </p>
                    <p v-else-if="latest.items.length === 0" class="pixiv-home__empty">
                        {{ t('pixiv.home.empty') }}
                    </p>
                    <div v-else v-px-scrollbar class="pixiv-home__covers">
                        <button
                            v-for="card in latest.items"
                            :key="card.key"
                            type="button"
                            class="pixiv-home__cover"
                            :title="card.title"
                            @click="onWorkClick(card, latest.items)"
                        >
                            <PixivRemoteThumb
                                :local-url="card.localUrl"
                                :remote-url="card.remoteUrl"
                                usage="cover"
                                :show-ring="false"
                                eager
                                :retry-label="t('pixiv.thumb.retry')"
                            >
                                <template #fallback>
                                    <PxIcon name="picture" :size="20" />
                                </template>
                            </PixivRemoteThumb>
                        </button>
                    </div>
                </section>
            </div>

            <div class="pixiv-home__column">
                <PixivSyncCard
                    class="pixiv-home__sync"
                    :configured="props.configured"
                    :overview="overview"
                    :loading="overviewPending"
                />

                <!-- 推荐用户（在线） -->
                <section
                    v-if="props.configured"
                    class="pixiv-home__panel"
                    :aria-label="t('pixiv.home.recommendedUsers')"
                >
                    <header class="pixiv-home__panel-head">
                        <h2 class="pixiv-home__panel-title">
                            <span class="pixiv-home__panel-icon" aria-hidden="true">
                                <PxIcon name="star-filled" :size="16" />
                            </span>
                            {{ t('pixiv.home.recommendedUsers') }}
                        </h2>
                    </header>
                    <div
                        v-if="recommendUsers.pending && recommendUsers.items.length === 0"
                        class="pixiv-home__users"
                        aria-hidden="true"
                    >
                        <span
                            v-for="index in HOME_USER_LIMIT"
                            :key="index"
                            class="pixiv-home__user-skeleton"
                        ></span>
                    </div>
                    <p
                        v-else-if="recommendUsers.error && recommendUsers.items.length === 0"
                        class="pixiv-home__error"
                        role="alert"
                    >
                        {{ recommendUsers.error }}
                        <button type="button" class="pixiv-home__retry" @click="retry">
                            {{ t('common.retry') }}
                        </button>
                    </p>
                    <p v-else-if="recommendUsers.items.length === 0" class="pixiv-home__empty">
                        {{ t('pixiv.home.empty') }}
                    </p>
                    <div v-else class="pixiv-home__users">
                        <button
                            v-for="user in recommendUsers.items"
                            :key="user.userId"
                            type="button"
                            class="pixiv-home__user"
                            @click="onUserClick(user)"
                        >
                            <span class="pixiv-home__avatar">
                                <PixivAvatar
                                    :url="user.avatarUrl"
                                    :name="user.userName"
                                    placeholder="P"
                                    fallback-class="pixiv-home__avatar-fallback"
                                    :retry-label="t('pixiv.thumb.retry')"
                                />
                            </span>
                            <span class="pixiv-home__user-text">
                                <span class="pixiv-home__user-name">{{ user.userName }}</span>
                                <span v-if="user.account" class="pixiv-home__user-account">
                                    @{{ user.account }}
                                </span>
                            </span>
                        </button>
                    </div>
                </section>

                <!-- 热门标签（本地优先，缺失回退在线热词） -->
                <section class="pixiv-home__panel" :aria-label="t('pixiv.home.hotTags')">
                    <header class="pixiv-home__panel-head">
                        <h2 class="pixiv-home__panel-title">
                            <span class="pixiv-home__panel-icon" aria-hidden="true">
                                <PxIcon name="tag" :size="16" />
                            </span>
                            {{ t('pixiv.home.hotTags') }}
                        </h2>
                    </header>
                    <div
                        v-if="hotTags.pending && hotTags.items.length === 0"
                        class="pixiv-home__tags"
                        aria-hidden="true"
                    >
                        <span
                            v-for="index in 5"
                            :key="index"
                            class="pixiv-home__tag-skeleton"
                        ></span>
                    </div>
                    <p
                        v-else-if="hotTags.error && hotTags.items.length === 0"
                        class="pixiv-home__error"
                        role="alert"
                    >
                        {{ hotTags.error }}
                        <button type="button" class="pixiv-home__retry" @click="retry">
                            {{ t('common.retry') }}
                        </button>
                    </p>
                    <p v-else-if="hotTags.items.length === 0" class="pixiv-home__empty">
                        {{ t('pixiv.home.empty') }}
                    </p>
                    <div v-else class="pixiv-home__tags">
                        <button
                            v-for="tag in hotTags.items"
                            :key="tag.tag"
                            type="button"
                            class="pixiv-home__tag"
                            :title="tag.tag"
                            @click="onTagClick(tag)"
                        >
                            <span class="pixiv-home__tag-name">
                                #{{ tag.translatedName || tag.tag }}
                            </span>
                            <span v-if="tag.count !== null" class="pixiv-home__tag-count px-num">
                                {{ tag.count }}
                            </span>
                        </button>
                    </div>
                </section>
            </div>
        </div>
    </section>
</template>

<style scoped>
.pixiv-home {
    display: flex;
    flex: 1;
    min-width: 0;
    min-height: 0;
    flex-direction: column;
    gap: var(--px-space-16);
    padding-inline: var(--px-page-gutter);
    padding-block-end: var(--px-page-gutter);
    overflow-y: auto;
}

/* 顶部入口：宽屏一行四列，窄屏两列换行。 */
.pixiv-home__entries {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: var(--px-space-12);
}

.pixiv-home__entry {
    display: flex;
    height: auto;
    min-width: 0;
    align-items: center;
    justify-content: flex-start;
    gap: var(--px-space-12);
    padding: var(--px-space-12) var(--px-space-16);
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

.pixiv-home__entry:hover {
    border-color: color-mix(in srgb, var(--px-color-brand) 32%, transparent);
    box-shadow: var(--px-shadow-1);
}

.pixiv-home__entry:focus-visible {
    outline: none;
    box-shadow: var(--px-focus-ring);
}

.pixiv-home__entry-icon {
    display: inline-flex;
    width: 38px;
    height: 38px;
    flex: 0 0 auto;
    align-items: center;
    justify-content: center;
    border-radius: var(--px-radius-12);
    background: color-mix(in srgb, var(--px-color-pixiv-brand) 10%, transparent);
    color: var(--px-color-pixiv-brand);
}

.pixiv-home__entry-text {
    display: flex;
    min-width: 0;
    flex: 1 1 auto;
    flex-direction: column;
    gap: var(--px-space-2);
}

.pixiv-home__entry-label {
    overflow: hidden;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: 18px;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.pixiv-home__entry-value {
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-18);
    font-weight: var(--px-font-weight-bold);
    line-height: var(--px-line-height-tight);
}

.pixiv-home__entry-skeleton {
    display: inline-block;
    width: 2.5em;
    height: var(--px-font-size-18);
    border-radius: var(--px-radius-8);
    background: var(--px-color-bg-2);
    line-height: 26px;
}

.pixiv-home__entry-arrow {
    display: inline-flex;
    align-items: center;
    color: var(--px-color-text-3);
}

/* 双列布局：左侧作品横滑带为主，右侧同步、用户与标签为辅。 */
.pixiv-home__layout {
    display: grid;
    grid-template-columns: minmax(0, 1.4fr) minmax(0, 1fr);
    gap: var(--px-space-16);
    align-items: start;
}

.pixiv-home__column {
    display: flex;
    min-width: 0;
    flex-direction: column;
    gap: var(--px-space-16);
}

/* 统一面板：细描边、轻投影与标题图标底衬，取代旧的 Ant 卡片外观。 */
.pixiv-home__panel {
    display: flex;
    min-width: 0;
    flex-direction: column;
    gap: var(--px-space-12);
    padding: var(--px-space-16);
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-20);
    background: var(--px-color-bg-1);
    box-shadow: var(--px-shadow-1);
}

.pixiv-home__panel-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--px-space-8);
}

.pixiv-home__panel-title {
    display: inline-flex;
    align-items: center;
    gap: var(--px-space-8);
    margin: 0;
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-14);
    line-height: 20px;
    font-weight: var(--px-font-weight-bold);
    letter-spacing: var(--px-tracking-tight);
}

.pixiv-home__panel-icon {
    display: inline-flex;
    width: 28px;
    height: 28px;
    align-items: center;
    justify-content: center;
    border-radius: var(--px-radius-8);
    background: color-mix(in srgb, var(--px-color-pixiv-brand) 10%, transparent);
    color: var(--px-color-pixiv-brand);
}

.pixiv-home__sync {
    margin: 0;
    border-radius: var(--px-radius-20);
    box-shadow: var(--px-shadow-1);
}

/* 横向滚动的一行小缩略图：一行放更多，超出可左右滚动看全。 */
.pixiv-home__covers {
    display: flex;
    flex-wrap: nowrap;
    gap: var(--px-space-8);
    overflow-x: auto;
    scroll-snap-type: x proximity;
}

.pixiv-home__cover {
    position: relative;
    display: block;
    width: 112px;
    height: 112px;
    flex: 0 0 112px;
    padding: 0;
    overflow: hidden;
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-12);
    background: var(--px-color-bg-2);
    cursor: pointer;
    scroll-snap-align: start;
    transition:
        border-color var(--px-motion-fast) var(--px-ease-standard),
        box-shadow var(--px-motion-fast) var(--px-ease-standard);
}

.pixiv-home__cover:hover {
    border-color: color-mix(in srgb, var(--px-color-brand) 38%, transparent);
    box-shadow: var(--px-shadow-1);
}

.pixiv-home__cover:focus-visible {
    outline: none;
    box-shadow: var(--px-focus-ring);
}

.pixiv-home__cover-skeleton {
    display: block;
    width: 112px;
    height: 112px;
    flex: 0 0 112px;
    border-radius: var(--px-radius-12);
    background: var(--px-color-bg-2);
}

.pixiv-home__users {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
    gap: var(--px-space-4);
}

.pixiv-home__user {
    display: flex;
    width: 100%;
    min-width: 0;
    align-items: center;
    justify-content: flex-start;
    gap: var(--px-space-8);
    padding: var(--px-space-4) var(--px-space-8);
    border: 0;
    border-radius: var(--px-radius-12);
    background: transparent;
    color: var(--px-color-text-1);
    cursor: pointer;
    text-align: start;
    transition: background var(--px-motion-fast) var(--px-ease-standard);
}

.pixiv-home__user:hover {
    background: var(--px-color-bg-2);
}

.pixiv-home__user:focus-visible {
    outline: none;
    box-shadow: var(--px-focus-ring);
}

.pixiv-home__avatar {
    position: relative;
    display: inline-flex;
    width: var(--px-control-h-sm);
    height: var(--px-control-h-sm);
    flex: 0 0 auto;
    align-items: center;
    justify-content: center;
    overflow: hidden;
    border-radius: var(--px-radius-full);
    background: var(--px-color-bg-2);
}

.pixiv-home__avatar-fallback {
    color: var(--px-color-pixiv-brand);
    font-size: var(--px-font-size-12);
    line-height: 18px;
    font-weight: var(--px-font-weight-bold);
}

.pixiv-home__user-text {
    display: flex;
    min-width: 0;
    flex: 1 1 auto;
    flex-direction: column;
    gap: var(--px-space-2);
}

.pixiv-home__user-name {
    overflow: hidden;
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-12);
    font-weight: var(--px-font-weight-medium);
    line-height: var(--px-line-height-tight);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.pixiv-home__user-account {
    overflow: hidden;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-11);
    line-height: var(--px-line-height-tight);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.pixiv-home__user-skeleton {
    display: block;
    height: var(--px-control-h-md);
    border-radius: var(--px-radius-12);
    background: var(--px-color-bg-2);
}

.pixiv-home__tags {
    display: flex;
    flex-wrap: wrap;
    gap: var(--px-space-8);
}

.pixiv-home__tag {
    display: inline-flex;
    align-items: center;
    gap: var(--px-space-4);
    padding: var(--px-space-4) var(--px-space-12);
    border: 1px solid transparent;
    border-radius: var(--px-radius-full);
    background: var(--px-color-bg-2);
    color: var(--px-color-text-2);
    cursor: pointer;
    font-size: var(--px-font-size-12);
    line-height: 18px;
    transition:
        background var(--px-motion-fast) var(--px-ease-standard),
        color var(--px-motion-fast) var(--px-ease-standard);
}

.pixiv-home__tag:hover {
    background: color-mix(in srgb, var(--px-color-pixiv-brand) 10%, transparent);
    color: var(--px-color-text-1);
}

.pixiv-home__tag:focus-visible {
    outline: none;
    box-shadow: var(--px-focus-ring);
}

.pixiv-home__tag-name {
    font-weight: var(--px-font-weight-medium);
}

.pixiv-home__tag-count {
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-11);
    line-height: 16px;
}

.pixiv-home__tag-skeleton {
    display: inline-block;
    width: 5em;
    height: var(--px-control-h-sm);
    border-radius: var(--px-radius-full);
    background: var(--px-color-bg-2);
}

.pixiv-home__error,
.pixiv-home__empty {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--px-space-8);
    margin: 0;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

.pixiv-home__error {
    color: var(--px-color-danger-fg);
}

.pixiv-home__retry {
    padding: 0 var(--px-space-8);
    border: 0;
    background: none;
    color: var(--px-color-brand);
    cursor: pointer;
    font: inherit;
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

.pixiv-home__retry:focus-visible {
    outline: 2px solid var(--px-color-brand);
    outline-offset: 2px;
}

@media (max-width: 899px) {
    .pixiv-home__entries {
        grid-template-columns: repeat(2, minmax(0, 1fr));
    }

    .pixiv-home__layout {
        grid-template-columns: minmax(0, 1fr);
    }
}

@media (prefers-reduced-motion: reduce) {
    .pixiv-home__entry,
    .pixiv-home__cover,
    .pixiv-home__user,
    .pixiv-home__tag {
        transition: none;
    }
}
</style>
