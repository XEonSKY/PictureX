<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import type { PixivCacheStats, PixivStatus, PixivWorkSummary } from '@picturex/contracts'
import { PxIcon, PxSkeleton, PxStatePanel } from '@xeonsky/app-ui'
import PixivDiscoveryStrip from './PixivDiscoveryStrip.vue'
import PixivRemoteThumb from './PixivRemoteThumb.vue'
import {
    getPixivCacheStats,
    getPixivStatus,
    listPixivAuthors,
    listPixivTags,
    listPixivWorks,
} from '../../api/pixiv'
import { t } from '@picturex/renderer/lib/i18n'
import { describeIpcError } from '@picturex/renderer/lib/ipc-error'
import { formatBytes, formatDateTime } from '@picturex/renderer/lib/format'
import { mergeIncrementalItems } from '../../lib/pixiv-merge'
import { usePixivOfflineMode } from '../../lib/pixiv-offline'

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

/** 加载中。 */
const loading = ref(true)
/** 失败文案。 */
const error = ref<string | null>(null)
/** 汇总数量。 */
const counts = ref({ works: 0, authors: 0, tags: 0 })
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
/** 首页汇总读取结果。 */
type HomeSummary = {
    /** 最近作品分页 */
    works: Awaited<ReturnType<typeof listPixivWorks>>
    /** 作者聚合分页 */
    authors: Awaited<ReturnType<typeof listPixivAuthors>>
    /** 标签聚合分页 */
    tags: Awaited<ReturnType<typeof listPixivTags>>
    /** 缓存占用 */
    cacheStats: Awaited<ReturnType<typeof getPixivCacheStats>>
    /** 账号与同步状态 */
    pixivStatus: Awaited<ReturnType<typeof getPixivStatus>>
}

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
 * 读取首页汇总：本地统计、缓存占用与账号状态。
 *
 * @returns 首页汇总
 */
async function readSummary(): Promise<HomeSummary> {
    const [works, authors, tags, cacheStats, pixivStatus] = await Promise.all([
        listPixivWorks({ limit: 12, sort: 'updated', direction: 'desc' }),
        listPixivAuthors({ limit: 1 }),
        listPixivTags({ limit: 1 }),
        getPixivCacheStats(),
        getPixivStatus(),
    ])
    return { works, authors, tags, cacheStats, pixivStatus }
}

/**
 * 把汇总写回页面。
 *
 * @param summary 首页汇总
 * @param incremental 为 true 时最近作品增量合并，否则整表替换
 * @returns 无
 */
function applySummary(summary: HomeSummary, incremental: boolean): void {
    counts.value = {
        works: summary.works.total,
        authors: summary.authors.total,
        tags: summary.tags.total,
    }
    recent.value = incremental
        ? mergeIncrementalItems(recent.value, summary.works.items, {
              keyOf: (work) => work.illustId,
              limit: 12,
          })
        : summary.works.items
    cache.value = summary.cacheStats
    status.value = summary.pixivStatus
}

/**
 * 读取首页统计。
 *
 * @returns 无
 */
async function load(): Promise<void> {
    if (!props.ready) {
        return
    }
    started = true
    loading.value = true
    error.value = null
    try {
        applySummary(await readSummary(), false)
    } catch (caught) {
        error.value = describeIpcError(caught, t('common.error'))
    } finally {
        loading.value = false
    }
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
        await load()
        return
    }
    try {
        applySummary(await readSummary(), true)
    } catch {
        // 增量刷新失败保留已展示内容，避免首页闪回骨架。
    }
}

onMounted(() => {
    void load()
})

watch(
    () => props.ready,
    (ready) => {
        if (ready && !started) {
            void load()
        }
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
    <section class="pixiv-home" :aria-label="t('pixiv.home.title')">
        <PxStatePanel
            v-if="error"
            :retry-text="t('common.retry')"
            tone="error"
            :title="t('common.error')"
            :message="error"
            @retry="load"
        />

        <template v-else-if="loading && !cache">
            <div class="pixiv-home__grid">
                <PxSkeleton v-for="index in 4" :key="index" :rows="3" />
            </div>
        </template>

        <template v-else>
            <div class="pixiv-home__grid">
                <button type="button" class="pixiv-home__stat" @click="emit('navigate', 'works')">
                    <span class="pixiv-home__stat-icon">
                        <PxIcon name="picture" :size="20" />
                    </span>
                    <span class="pixiv-home__stat-value">{{ counts.works }}</span>
                    <span class="pixiv-home__stat-label">{{ t('pixiv.section.works') }}</span>
                </button>
                <button type="button" class="pixiv-home__stat" @click="emit('navigate', 'authors')">
                    <span class="pixiv-home__stat-icon">
                        <PxIcon name="album" :size="20" />
                    </span>
                    <span class="pixiv-home__stat-value">{{ counts.authors }}</span>
                    <span class="pixiv-home__stat-label">{{ t('pixiv.section.authors') }}</span>
                </button>
                <button type="button" class="pixiv-home__stat" @click="emit('navigate', 'tags')">
                    <span class="pixiv-home__stat-icon">
                        <PxIcon name="tag" :size="20" />
                    </span>
                    <span class="pixiv-home__stat-value">{{ counts.tags }}</span>
                    <span class="pixiv-home__stat-label">{{ t('pixiv.section.tags') }}</span>
                </button>
                <div class="pixiv-home__stat pixiv-home__stat--static">
                    <span class="pixiv-home__stat-icon">
                        <PxIcon name="storage" :size="20" />
                    </span>
                    <span class="pixiv-home__stat-value">{{ cacheText }}</span>
                    <span class="pixiv-home__stat-label">{{ t('pixiv.home.cache') }}</span>
                </div>
            </div>

            <div class="pixiv-home__meta">
                <span>{{ lastSyncText }}</span>
                <span v-if="status?.userName" class="pixiv-home__account">
                    {{ t('pixiv.home.account', { name: status.userName }) }}
                </span>
            </div>

            <!-- 快捷功能：同步、我的主页各页签、搜索与设置，让首页不止是数字。 -->
            <div class="pixiv-home__quick">
                <h2 class="pixiv-home__section-title">{{ t('pixiv.home.quick') }}</h2>
                <div class="pixiv-home__quick-grid">
                    <button type="button" class="pixiv-home__action" @click="emit('sync')">
                        <span class="pixiv-home__action-icon">
                            <PxIcon name="refresh" :size="20" />
                        </span>
                        <span class="pixiv-home__action-label">{{
                            t('pixiv.home.action.sync')
                        }}</span>
                    </button>
                    <button
                        type="button"
                        class="pixiv-home__action"
                        @click="emit('me', 'bookmarks')"
                    >
                        <span class="pixiv-home__action-icon">
                            <PxIcon name="star" :size="20" />
                        </span>
                        <span class="pixiv-home__action-label">{{ t('pixiv.me.bookmarks') }}</span>
                    </button>
                    <button
                        type="button"
                        class="pixiv-home__action"
                        @click="emit('me', 'following')"
                    >
                        <span class="pixiv-home__action-icon">
                            <PxIcon name="album" :size="20" />
                        </span>
                        <span class="pixiv-home__action-label">{{ t('pixiv.me.following') }}</span>
                    </button>
                    <button type="button" class="pixiv-home__action" @click="emit('me', 'history')">
                        <span class="pixiv-home__action-icon">
                            <PxIcon name="recent" :size="20" />
                        </span>
                        <span class="pixiv-home__action-label">{{ t('pixiv.me.history') }}</span>
                    </button>
                    <button type="button" class="pixiv-home__action" @click="emit('search')">
                        <span class="pixiv-home__action-icon">
                            <PxIcon name="search" :size="20" />
                        </span>
                        <span class="pixiv-home__action-label">{{
                            t('pixiv.home.action.search')
                        }}</span>
                    </button>
                    <button type="button" class="pixiv-home__action" @click="emit('settings')">
                        <span class="pixiv-home__action-icon">
                            <PxIcon name="settings" :size="20" />
                        </span>
                        <span class="pixiv-home__action-label">
                            {{ t('pixiv.home.action.settings') }}
                        </span>
                    </button>
                </div>
            </div>

            <!-- 发现入口：榜单 / 推荐 / 最新，点击落到在线推荐流的对应页签。 -->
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
            </div>

            <!-- 发现条：官方特辑与推荐画师只在登录后的在线模式出现，本地模式整块不渲染。 -->
            <PixivDiscoveryStrip v-if="!offline" @author="emit('open-author', $event)" />

            <!-- 最近作品：封面缩略图网格，点击进入查看器，让首页有真实图片展示。 -->
            <div v-if="recent.length > 0" class="pixiv-home__recent">
                <h2 class="pixiv-home__section-title">{{ t('pixiv.home.recent') }}</h2>
                <div class="pixiv-home__recent-grid">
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
    padding: var(--px-space-12) 0 var(--px-page-gutter);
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
    display: flex;
    flex-direction: column;
    gap: var(--px-space-12);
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
</style>
