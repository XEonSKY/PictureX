<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type {
    PixivCacheStats,
    PixivOverview,
    PixivStatus,
    PixivWorkSummary,
} from '@picturex/contracts'
import { PxButton, PxIcon, PxStatePanel } from '@xeonsky/app-ui'
import PixivDiscoveryStrip from './PixivDiscoveryStrip.vue'
import PixivRemoteThumb from './PixivRemoteThumb.vue'
import {
    getPixivCacheStats,
    getPixivOverview,
    getPixivStatus,
    listPixivAuthors,
    listPixivTags,
    listPixivWorks,
} from '../../api/pixiv'
import { t } from '@picturex/renderer/lib/i18n'
import { describeIpcError } from '@picturex/renderer/lib/ipc-error'
import { formatBytes, formatDateTime } from '@picturex/renderer/lib/format'
import { mergeHomeCounts, mergeHomeRecent, type HomeCounts } from '../../lib/pixiv-home-sections'
import { scheduleDeferredTask } from '../../lib/pixiv-home-schedule'
import { createLiveCountsHandler } from '../../lib/pixiv-home-live'
import { usePixivOfflineMode } from '../../lib/pixiv-offline'

/** 首页首屏分段：各自请求、各自占位，慢请求不阻塞整页。 */
type HomeSection = 'works' | 'counts' | 'cache' | 'status'

/** 组件属性。 */
const props = defineProps<{
    /** 引擎是否就绪 */
    ready: boolean
    /** 外部刷新信号 */
    revision: number
}>()

/** 组件事件。 */
const emit = defineEmits<{
    /** 打开分区 */
    navigate: [section: 'works' | 'authors' | 'tags']
    /** 打开在线推荐流并停在指定页签 */
    feed: [kind: 'ranking' | 'recommend' | 'new']
    /** 打开我的主页指定页签 */
    me: [tab: 'bookmarks' | 'following' | 'followers' | 'history']
    /** 同步收藏资料库 */
    sync: []
    /** 进入搜索视图 */
    search: []
    /** 打开 Pixiv 设置 */
    settings: []
    /** 打开某件作品的查看器 */
    'open-work': [work: PixivWorkSummary]
    /** 打开推荐画师的作者页 */
    'open-author': [target: { userId: string; userName: string; online: boolean }]
}>()

/** 首屏分段加载状态：true 表示该分段仍在读取。 */
const pending = ref<Record<HomeSection, boolean>>({
    works: true,
    counts: true,
    cache: true,
    status: true,
})
/** 主内容失败文案；只由最近作品读取失败触发，其余分段失败各自降级。 */
const error = ref<string | null>(null)
/** 分段计数：未读到为 null，模板显示占位而不是 0。 */
const counts = ref<HomeCounts>({ works: null, authors: null, tags: null })
/** 作品/作者/标签的本地与全部计数；失败时回退到列表 total。 */
const overview = ref<PixivOverview | null>(null)
/** 缓存统计。 */
const cache = ref<PixivCacheStats | null>(null)
/** 账号与同步状态。 */
const status = ref<PixivStatus | null>(null)
/** 最近作品（首页图片卡预览）。 */
const recent = ref<PixivWorkSummary[]>([])
/** 本地模式：官方特辑与推荐画师整块不渲染，也不发在线请求。 */
const offline = usePixivOfflineMode()
/** 是否已经读取过首页：就绪信号晚到时只补一次首屏。 */
let started = false
/** 加载代次：重试、就绪变化或卸载后，迟到结果直接丢弃。 */
let generation = 0
/** 组件是否已卸载。 */
let disposed = false

/** 首页滚动宿主：作为发现条可见性观察的根节点。 */
const rootRef = ref<HTMLElement | null>(null)
/** 发现条可见性锚点：放在发现入口块底部，不额外占用布局间距。 */
const discoveryAnchor = ref<HTMLElement | null>(null)
/** 是否允许发现条发起在线请求。 */
const discoveryEnabled = ref(false)
/** 发现条是否已经安排过可见性观察。 */
let discoveryArmed = false
/** 取消已安排的延迟任务。 */
let cancelDiscovery: (() => void) | null = null
/** 发现条可见性观察器。 */
let discoveryObserver: IntersectionObserver | null = null

/** 上次同步文案。 */
const lastSyncText = computed<string>(() =>
    status.value?.lastSyncAt
        ? t('pixiv.home.lastSync', {
              time: formatDateTime(status.value.lastSyncAt),
          })
        : t('pixiv.home.neverSync'),
)

/** 缓存占用文案。 */
const cacheText = computed<string>(() => (cache.value ? formatBytes(cache.value.totalBytes) : '—'))

/**
 * 生成一个维度的计数文案。
 *
 * 有总览时显示「本地 / 全部」，否则回退到单一总数。
 *
 * @param dimension 维度
 * @returns 展示文案
 */
function countText(dimension: 'works' | 'images' | 'authors' | 'tags'): string {
    const current = overview.value
    if (current !== null) {
        return t(dimension === 'images' ? 'pixiv.home.linkedTotal' : 'pixiv.home.localTotal', {
            local: current[dimension].local,
            total: current[dimension].total,
        })
    }
    if (dimension === 'images') {
        return '—'
    }
    return String(counts.value[dimension] ?? '—')
}

/**
 * 发现入口：榜单 / 推荐 / 最新，分别对应在线推荐流的一个页签。
 *
 * 文案键与图标固定，点击只抛出页签，落点由宿主决定。
 */
const entries = [
    {
        kind: 'ranking' as const,
        icon: 'star-filled' as const,
        label: 'pixiv.home.entry.ranking',
        hint: 'pixiv.home.entry.rankingHint',
    },
    {
        kind: 'recommend' as const,
        icon: 'sparkle' as const,
        label: 'pixiv.home.entry.recommend',
        hint: 'pixiv.home.entry.recommendHint',
    },
    {
        kind: 'new' as const,
        icon: 'recent' as const,
        label: 'pixiv.home.entry.new',
        hint: 'pixiv.home.entry.newHint',
    },
]

/** 未登录提示：在线推荐流需要登录，入口上先给一行说明。 */
const needsLogin = computed<boolean>(() => status.value !== null && !status.value.loggedIn)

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
 * 标记某个首屏分段完成读取。
 *
 * @param section 分段名
 * @returns 无
 */
function settle(section: HomeSection): void {
    pending.value = { ...pending.value, [section]: false }
}

/**
 * 读取最近作品与作品总数。
 *
 * @param token 读取代次
 * @returns 无
 */
async function loadWorks(token: number): Promise<void> {
    try {
        // 首页最近作品只列本地存在过的作品；纯在线浏览条目不上首页。
        const page = await listPixivWorks({
            limit: 12,
            sort: 'updated',
            direction: 'desc',
            localOnly: true,
        })
        if (!isCurrent(token)) {
            return
        }
        recent.value = mergeHomeRecent(recent.value, page.items, { incremental: false, limit: 12 })
        counts.value = mergeHomeCounts(counts.value, { works: page.total })
    } catch (caught) {
        if (isCurrent(token)) {
            error.value = describeIpcError(caught, t('common.error'))
        }
    } finally {
        if (isCurrent(token)) {
            settle('works')
        }
    }
}

/**
 * 读取作品/作者/标签的本地与全部计数。
 *
 * 优先走总览聚合接口；失败时回退到两个列表的 total，保证首页仍有数字可看。
 *
 * @param token 读取代次
 * @returns 无
 */
async function loadCounts(token: number): Promise<void> {
    try {
        const next = await getPixivOverview()
        if (isCurrent(token)) {
            overview.value = next
            counts.value = mergeHomeCounts(counts.value, {
                works: next.works.total,
                authors: next.authors.total,
                tags: next.tags.total,
            })
        }
    } catch {
        // 总览接口失败时回退到列表 total，首页计数仍能显示。
        const [authors, tags] = await Promise.allSettled([
            listPixivAuthors({ limit: 1 }),
            listPixivTags({ limit: 1 }),
        ])
        if (!isCurrent(token)) {
            return
        }
        const patch: Partial<HomeCounts> = {}
        if (authors.status === 'fulfilled') {
            patch.authors = authors.value.total
        }
        if (tags.status === 'fulfilled') {
            patch.tags = tags.value.total
        }
        counts.value = mergeHomeCounts(counts.value, patch)
    }
    if (!isCurrent(token)) {
        return
    }
    settle('counts')
}

/**
 * 读取账号与同步状态。
 *
 * @param token 读取代次
 * @returns 无
 */
async function loadStatus(token: number): Promise<void> {
    try {
        const next = await getPixivStatus()
        if (isCurrent(token)) {
            status.value = next
        }
    } catch {
        // 状态读取失败只影响同步说明，保留占位，不阻塞主内容。
    } finally {
        if (isCurrent(token)) {
            settle('status')
        }
    }
}

/**
 * 读取缓存占用：独立异步，不参与首屏主内容的等待。
 *
 * @param token 读取代次
 * @returns 无
 */
async function loadCache(token: number): Promise<void> {
    try {
        const next = await getPixivCacheStats()
        if (isCurrent(token)) {
            cache.value = next
        }
    } catch {
        // 缓存统计失败只影响占用数字，主内容照常展示。
    } finally {
        if (isCurrent(token)) {
            settle('cache')
        }
    }
}

/**
 * 读取首页：四段独立发起，先到先渲染。
 *
 * @returns 无
 */
function load(): void {
    if (!props.ready) {
        return
    }
    started = true
    const token = ++generation
    error.value = null
    pending.value = { works: true, counts: true, cache: true, status: true }
    void loadWorks(token)
    void loadCounts(token)
    void loadStatus(token)
    void loadCache(token)
}

/**
 * 数据变化时增量刷新：最近作品插到头部，统计与缓存占用静默更新。
 *
 * @returns 无
 */
async function refreshLatest(): Promise<void> {
    if (!props.ready) {
        return
    }
    if (!started) {
        load()
        return
    }
    // 首屏任一分段仍在读取时跳过：本轮读取已包含最新数据，重复请求只会彼此覆盖。
    if (Object.values(pending.value).some(Boolean)) {
        return
    }
    const token = generation
    await Promise.allSettled([
        refreshWorks(token),
        refreshCounts(token),
        refreshStatus(token),
        refreshCache(token),
    ])
}

/**
 * 增量刷新最近作品；失败时保留已展示内容，避免首页闪回骨架。
 *
 * @param token 读取代次
 * @returns 无
 */
async function refreshWorks(token: number): Promise<void> {
    try {
        const page = await listPixivWorks({
            limit: 12,
            sort: 'updated',
            direction: 'desc',
            localOnly: true,
        })
        if (!isCurrent(token)) {
            return
        }
        recent.value = mergeHomeRecent(recent.value, page.items, { incremental: true, limit: 12 })
        counts.value = mergeHomeCounts(counts.value, { works: page.total })
    } catch {
        // 增量刷新失败保留已展示内容，下一次数据变化再试。
    }
}

/**
 * 增量刷新作者与标签总数。
 *
 * @param token 读取代次
 * @returns 无
 */
async function refreshCounts(token: number): Promise<void> {
    await loadCounts(token)
}

/**
 * 增量刷新账号与同步状态。
 *
 * @param token 读取代次
 * @returns 无
 */
async function refreshStatus(token: number): Promise<void> {
    await loadStatus(token)
}

/**
 * 增量刷新缓存占用。
 *
 * @param token 读取代次
 * @returns 无
 */
async function refreshCache(token: number): Promise<void> {
    await loadCache(token)
}

/**
 * 打开发现条的在线请求。
 *
 * @returns 无
 */
function enableDiscovery(): void {
    cancelDiscovery = null
    if (disposed || offline.value) {
        return
    }
    discoveryEnabled.value = true
}

/**
 * 首屏主内容就绪后，等发现入口进入视口再延迟发起在线请求。
 *
 * 本地模式不挂载；环境没有 IntersectionObserver 时按当前可见处理。
 *
 * @returns 无
 */
function armDiscovery(): void {
    if (disposed || discoveryArmed || offline.value) {
        return
    }
    const root = rootRef.value
    const anchor = discoveryAnchor.value
    if (!root || !anchor) {
        return
    }
    discoveryArmed = true
    if (typeof IntersectionObserver === 'undefined') {
        cancelDiscovery = scheduleDeferredTask(enableDiscovery)
        return
    }
    const observer = new IntersectionObserver(
        (entries) => {
            if (!entries.some((entry) => entry.isIntersecting)) {
                return
            }
            observer.disconnect()
            discoveryObserver = null
            cancelDiscovery = scheduleDeferredTask(enableDiscovery)
        },
        { root, rootMargin: '200px 0px' },
    )
    discoveryObserver = observer
    observer.observe(anchor)
}

/** 本地模式立即关掉发现条；在线模式下等首屏主内容稳定再安排可见性观察。 */
watch(
    [
        () => pending.value.works,
        () => pending.value.counts,
        () => pending.value.status,
        offline,
        error,
    ],
    () => {
        if (offline.value) {
            cancelDiscovery?.()
            cancelDiscovery = null
            discoveryObserver?.disconnect()
            discoveryObserver = null
            discoveryArmed = false
            discoveryEnabled.value = false
            return
        }
        if (error.value !== null) {
            return
        }
        if (pending.value.works || pending.value.counts || pending.value.status) {
            return
        }
        void nextTick(armDiscovery)
    },
    { immediate: true },
)

/** 任务事件订阅；组件卸载时统一退订。 */
let unsubscribeTasks: (() => void) | null = null

/** 任务进行中实时刷新计数：同步只写库，不盯事件就只能等任务结束才看到数字。 */
const onTaskEvent = createLiveCountsHandler({
    enabled: () => !disposed && started && !Object.values(pending.value).some(Boolean),
    refresh: () => {
        void refreshWorks(generation)
        void refreshCounts(generation)
    },
})

onMounted(() => {
    load()
    unsubscribeTasks = window.picturex.engine.onEvent(onTaskEvent)
})

onBeforeUnmount(() => {
    disposed = true
    generation += 1
    unsubscribeTasks?.()
    unsubscribeTasks = null
    cancelDiscovery?.()
    cancelDiscovery = null
    discoveryObserver?.disconnect()
    discoveryObserver = null
})

watch(
    () => props.ready,
    (ready) => {
        // 就绪状态变化时作废在途请求，避免旧引擎结果覆盖新一轮首屏；
        // 重新就绪后重读一次，防止被作废的请求留下永久占位。
        generation += 1
        if (!ready) {
            started = false
            return
        }
        load()
    },
)

watch(
    () => props.revision,
    () => {
        void refreshLatest()
    },
)
</script>
<template>
    <section ref="rootRef" v-px-scrollbar class="pixiv-home" :aria-label="t('pixiv.home.title')">
        <PxStatePanel
            v-if="error"
            :retry-text="t('common.retry')"
            tone="error"
            :title="t('common.error')"
            :message="error"
            @retry="load"
        />

        <template v-else>
            <!-- 首屏头部：账号、同步状态与两个主操作，其他页签收进底部“我的”。 -->
            <header class="pixiv-home__header">
                <div class="pixiv-home__identity">
                    <span class="pixiv-home__identity-icon" aria-hidden="true">
                        <PxIcon name="sparkle" :size="20" />
                    </span>
                    <div class="pixiv-home__identity-text">
                        <p class="pixiv-home__account-title">
                            {{
                                status?.userName
                                    ? t('pixiv.home.accountLine', { name: status.userName })
                                    : t('pixiv.home.title')
                            }}
                        </p>
                        <p class="pixiv-home__meta">
                            <span v-if="pending.status" class="pixiv-home__meta-placeholder">{{
                                t('common.loading')
                            }}</span>
                            <span v-else>{{ lastSyncText }}</span>
                        </p>
                    </div>
                </div>
                <div class="pixiv-home__header-actions">
                    <PxButton type="primary" @click="emit('sync')">
                        {{ t('pixiv.home.action.sync') }}
                    </PxButton>
                    <PxButton @click="emit('search')">
                        {{ t('pixiv.home.action.search') }}
                    </PxButton>
                </div>
            </header>

            <!-- 最近作品：首页第一视觉区块，先看内容再看入口。 -->
            <div v-if="pending.works || recent.length > 0" class="pixiv-home__recent">
                <h2 class="pixiv-home__section-title">{{ t('pixiv.home.recent') }}</h2>
                <div
                    v-if="pending.works && recent.length === 0"
                    class="pixiv-home__recent-grid"
                    aria-hidden="true"
                >
                    <span
                        v-for="index in 6"
                        :key="index"
                        class="pixiv-home__thumb-placeholder"
                    ></span>
                </div>
                <div v-else class="pixiv-home__recent-grid">
                    <button
                        v-for="work in recent"
                        :key="work.illustId"
                        type="button"
                        class="pixiv-home__thumb"
                        :title="work.title"
                        @click="emit('open-work', work)"
                    >
                        <PixivRemoteThumb
                            :local-url="work.coverThumbUrl"
                            :remote-url="work.remoteThumbUrl"
                            usage="thumb"
                            :show-ring="false"
                        >
                            <template #fallback>
                                <PxIcon name="picture" :size="20" />
                            </template>
                        </PixivRemoteThumb>
                    </button>
                </div>
            </div>

            <!-- 发现入口：唯一一组“去哪里看”的入口，与“我的”动作分开。 -->
            <div class="pixiv-home__discover">
                <h2 class="pixiv-home__section-title">{{ t('pixiv.home.discover') }}</h2>
                <div class="pixiv-home__discover-grid">
                    <button
                        v-for="entry in entries"
                        :key="entry.kind"
                        type="button"
                        class="pixiv-home__entry"
                        @click="emit('feed', entry.kind)"
                    >
                        <span class="pixiv-home__entry-icon">
                            <PxIcon :name="entry.icon" :size="20" />
                        </span>
                        <span class="pixiv-home__entry-text">
                            <span class="pixiv-home__entry-title">{{ t(entry.label) }}</span>
                            <span class="pixiv-home__entry-hint">{{ t(entry.hint) }}</span>
                        </span>
                        <span v-if="needsLogin" class="pixiv-home__entry-badge">
                            {{ t('pixiv.home.entry.needLogin') }}
                        </span>
                        <PxIcon class="pixiv-home__entry-arrow" name="chevron-right" :size="16" />
                    </button>
                </div>
                <!-- 可见性锚点：绝对定位，不额外占用发现块与发现条之间的间距。 -->
                <span ref="discoveryAnchor" class="pixiv-home__anchor" aria-hidden="true"></span>
            </div>

            <!-- 发现条：首屏稳定且发现入口可见后才开启在线请求；本地模式整块不渲染。 -->
            <PixivDiscoveryStrip
                v-if="!offline"
                :enabled="discoveryEnabled"
                @author="emit('open-author', $event)"
            />

            <!-- 统计压成一行内联指标，不再占四张大卡。 -->
            <div class="pixiv-home__stats" role="list">
                <button
                    type="button"
                    class="pixiv-home__stat-inline"
                    role="listitem"
                    @click="emit('navigate', 'works')"
                >
                    <span class="pixiv-home__stat-label">{{ t('pixiv.section.works') }}</span>
                    <span v-if="pending.counts" class="pixiv-home__value-placeholder"></span>
                    <span v-else class="pixiv-home__stat-value px-num">{{
                        countText('works')
                    }}</span>
                </button>
                <div class="pixiv-home__stat-inline" role="listitem">
                    <span class="pixiv-home__stat-label">{{ t('pixiv.home.images') }}</span>
                    <span v-if="pending.counts" class="pixiv-home__value-placeholder"></span>
                    <span v-else class="pixiv-home__stat-value px-num">{{
                        countText('images')
                    }}</span>
                </div>
                <button
                    type="button"
                    class="pixiv-home__stat-inline"
                    role="listitem"
                    @click="emit('navigate', 'authors')"
                >
                    <span class="pixiv-home__stat-label">{{ t('pixiv.section.authors') }}</span>
                    <span v-if="pending.counts" class="pixiv-home__value-placeholder"></span>
                    <span v-else class="pixiv-home__stat-value px-num">{{
                        countText('authors')
                    }}</span>
                </button>
                <button
                    type="button"
                    class="pixiv-home__stat-inline"
                    role="listitem"
                    @click="emit('navigate', 'tags')"
                >
                    <span class="pixiv-home__stat-label">{{ t('pixiv.section.tags') }}</span>
                    <span v-if="pending.counts" class="pixiv-home__value-placeholder"></span>
                    <span v-else class="pixiv-home__stat-value px-num">{{
                        countText('tags')
                    }}</span>
                </button>
                <div class="pixiv-home__stat-inline" role="listitem">
                    <span class="pixiv-home__stat-label">{{ t('pixiv.home.cache') }}</span>
                    <span v-if="pending.cache" class="pixiv-home__value-placeholder"></span>
                    <span v-else class="pixiv-home__stat-value px-num">{{ cacheText }}</span>
                </div>
            </div>

            <!-- “我的”入口：收藏、关注、历史与设置，不与发现入口重复。 -->
            <div class="pixiv-home__mine">
                <h2 class="pixiv-home__section-title">{{ t('pixiv.home.mine') }}</h2>
                <div class="pixiv-home__mine-row">
                    <PxButton size="small" @click="emit('me', 'bookmarks')">
                        {{ t('pixiv.me.bookmarks') }}
                    </PxButton>
                    <PxButton size="small" @click="emit('me', 'following')">
                        {{ t('pixiv.me.following') }}
                    </PxButton>
                    <PxButton size="small" @click="emit('me', 'history')">
                        {{ t('pixiv.me.history') }}
                    </PxButton>
                    <PxButton size="small" @click="emit('settings')">
                        {{ t('pixiv.home.action.settings') }}
                    </PxButton>
                </div>
            </div>
        </template>
    </section>
</template>

<style scoped>
.pixiv-home {
    display: flex;
    flex: 1;
    min-height: 0;
    flex-direction: column;
    gap: var(--px-space-24);
    /* 抵消父级的页面边距：滚动宿主占满整行，细滚动条贴住页面右缘，
     * 内容仍按页面 gutter 内缩。 */
    margin-inline: calc(var(--px-page-gutter) * -1);
    padding: var(--px-space-12) var(--px-page-gutter) var(--px-page-gutter);
    overflow-y: auto;
}

.pixiv-home__grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
    gap: var(--px-space-12);
}

.pixiv-home__stat {
    display: flex;
    align-items: flex-start;
    flex-direction: column;
    gap: var(--px-space-4);
    padding: var(--px-space-16);
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-16);
    background: var(--px-color-bg-1);
    color: var(--px-color-text-1);
    cursor: pointer;
    text-align: start;
    transition:
        border-color var(--px-motion-fast) var(--px-ease-standard),
        background var(--px-motion-fast) var(--px-ease-standard);
}

.pixiv-home__stat:hover {
    border-color: var(--px-color-brand);
    background: var(--px-color-bg-2);
}

.pixiv-home__stat:focus-visible {
    outline: 2px solid var(--px-color-brand);
    outline-offset: 1px;
}

.pixiv-home__stat--static {
    cursor: default;
}

.pixiv-home__stat-icon {
    display: inline-flex;
    color: var(--px-color-brand);
}

.pixiv-home__stat-value {
    font-size: var(--px-font-size-22);
    font-variant-numeric: tabular-nums;
    font-weight: var(--px-font-weight-bold);
    line-height: var(--px-line-height-tight);
}

.pixiv-home__stat-label {
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
}

/* 分段加载占位：尺寸贴近真实文本，数据到达时不引起布局跳动。 */
.pixiv-home__value-placeholder {
    display: inline-block;
    width: 2.5em;
    height: 1em;
    border-radius: var(--px-radius-8);
    background: var(--px-color-bg-2);
    vertical-align: middle;
}

.pixiv-home__meta-placeholder {
    display: inline-block;
    width: 120px;
    height: 1em;
    border-radius: var(--px-radius-8);
    background: var(--px-color-bg-2);
}

.pixiv-home__meta {
    display: flex;
    flex-wrap: wrap;
    gap: var(--px-space-8) var(--px-space-16);
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
}

.pixiv-home__account {
    color: var(--px-color-text-2);
}

/* 快捷功能区：小标题 + 图标动作卡，扁平描边、悬停高亮。 */
.pixiv-home__quick {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-12);
}

.pixiv-home__section-title {
    margin: 0;
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-14);
    font-weight: var(--px-font-weight-medium);
}

.pixiv-home__quick-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(120px, 1fr));
    gap: var(--px-space-12);
}

.pixiv-home__action {
    display: flex;
    align-items: center;
    gap: var(--px-space-8);
    padding: var(--px-space-12) var(--px-space-16);
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-16);
    background: var(--px-color-bg-1);
    color: var(--px-color-text-1);
    cursor: pointer;
    text-align: start;
    transition:
        border-color var(--px-motion-fast) var(--px-ease-standard),
        background var(--px-motion-fast) var(--px-ease-standard);
}

.pixiv-home__action:hover {
    border-color: var(--px-color-brand);
    background: var(--px-color-bg-2);
}

.pixiv-home__action:focus-visible {
    outline: 2px solid var(--px-color-brand);
    outline-offset: 1px;
}

.pixiv-home__action-icon {
    display: inline-flex;
    flex: 0 0 auto;
    color: var(--px-color-brand);
}

.pixiv-home__action-label {
    overflow: hidden;
    font-size: var(--px-font-size-14);
    text-overflow: ellipsis;
    white-space: nowrap;
}

/* 发现入口：三张横向卡片，图标 + 标题 + 一行说明，右侧箭头提示可进入。 */
.pixiv-home__discover {
    position: relative;
    display: flex;
    flex-direction: column;
    gap: var(--px-space-12);
}

/* 可见性锚点：绝对定位在发现块底部，不额外占用布局间距。 */
.pixiv-home__anchor {
    position: absolute;
    right: 0;
    bottom: 0;
    left: 0;
    height: 1px;
    pointer-events: none;
}

.pixiv-home__discover-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
    gap: var(--px-space-12);
}

.pixiv-home__entry {
    display: flex;
    min-height: var(--px-control-h-lg);
    align-items: center;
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
        background var(--px-motion-fast) var(--px-ease-standard);
}

.pixiv-home__entry:hover {
    border-color: var(--px-color-brand);
    background: var(--px-color-bg-2);
}

.pixiv-home__entry:focus-visible {
    outline: 2px solid var(--px-color-brand);
    outline-offset: 1px;
}

.pixiv-home__entry-icon {
    display: inline-flex;
    flex: 0 0 auto;
    align-items: center;
    justify-content: center;
    width: var(--px-control-h-md);
    height: var(--px-control-h-md);
    border-radius: var(--px-radius-full);
    background: color-mix(in srgb, var(--px-color-pixiv-brand) 12%, transparent);
    color: var(--px-color-pixiv-brand);
}

.pixiv-home__entry-text {
    display: flex;
    min-width: 0;
    flex: 1 1 auto;
    flex-direction: column;
    gap: var(--px-space-2);
}

.pixiv-home__entry-title {
    overflow: hidden;
    font-size: var(--px-font-size-14);
    font-weight: var(--px-font-weight-medium);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.pixiv-home__entry-hint {
    overflow: hidden;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    text-overflow: ellipsis;
    white-space: nowrap;
}

/* 未登录徽标：说明这一入口需要账号，不阻止点击，落点页会给登录引导。 */
.pixiv-home__entry-badge {
    flex: 0 0 auto;
    padding: 0 var(--px-space-8);
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-full);
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: 20px;
    white-space: nowrap;
}

.pixiv-home__entry-arrow {
    flex: 0 0 auto;
    color: var(--px-color-text-3);
}

/* 最近作品：3:4 封面网格；缩略图按钮必须定位，供内部绝对定位的缩略图铺满。 */
.pixiv-home__recent {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-12);
}

.pixiv-home__recent-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(120px, 1fr));
    gap: var(--px-space-8);
}

/* 最近作品占位：直接按 3:4 封面尺寸占位，缩略图到达时网格不跳动。 */
.pixiv-home__thumb-placeholder {
    display: block;
    width: 100%;
    aspect-ratio: 3 / 4;
    border-radius: var(--px-radius-12);
    background: var(--px-color-bg-2);
}

.pixiv-home__thumb {
    position: relative;
    display: block;
    width: 100%;
    aspect-ratio: 3 / 4;
    padding: 0;
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-12);
    background: var(--px-color-bg-2);
    cursor: pointer;
    overflow: hidden;
    transition: border-color var(--px-motion-fast) var(--px-ease-standard);
}

.pixiv-home__thumb:hover {
    border-color: var(--px-color-brand);
}

.pixiv-home__thumb:focus-visible {
    outline: 2px solid var(--px-color-brand);
    outline-offset: 1px;
}

@media (prefers-reduced-motion: reduce) {
    .pixiv-home__stat,
    .pixiv-home__action,
    .pixiv-home__entry,
    .pixiv-home__thumb {
        transition: none;
    }
}

/* 首屏头部：左侧账号，右侧主操作；窄屏自动换行。 */
.pixiv-home__header {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--px-space-12);
}

.pixiv-home__identity {
    display: flex;
    align-items: center;
    gap: var(--px-space-12);
    min-width: 0;
}

.pixiv-home__identity-icon {
    display: flex;
    align-items: center;
    justify-content: center;
    width: var(--px-control-h-md);
    height: var(--px-control-h-md);
    border-radius: var(--px-radius-12);
    background: color-mix(in srgb, var(--px-color-brand) 12%, transparent);
    color: var(--px-color-brand);
}

.pixiv-home__identity-text {
    display: flex;
    min-width: 0;
    flex-direction: column;
    gap: var(--px-space-2);
}

.pixiv-home__account-title {
    overflow: hidden;
    margin: 0;
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-16);
    font-weight: 600;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.pixiv-home__header-actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--px-space-8);
}

/* 统计行：一行内联指标，分隔线代替卡片。 */
.pixiv-home__stats {
    display: flex;
    flex-wrap: wrap;
    align-items: stretch;
    gap: var(--px-space-8);
}

.pixiv-home__stat-inline {
    display: flex;
    flex: 1 1 160px;
    flex-direction: column;
    gap: var(--px-space-2);
    padding: var(--px-space-8) var(--px-space-12);
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-12);
    background: var(--px-color-bg-1);
    color: var(--px-color-text-1);
    font: inherit;
    text-align: start;
}

button.pixiv-home__stat-inline {
    cursor: pointer;
}

button.pixiv-home__stat-inline:hover {
    border-color: var(--px-color-border);
    background: var(--px-color-bg-2);
}

.pixiv-home__stat-value {
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-14);
    font-weight: 600;
}

.pixiv-home__mine {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-8);
}

.pixiv-home__mine-row {
    display: flex;
    flex-wrap: wrap;
    gap: var(--px-space-8);
}
</style>
