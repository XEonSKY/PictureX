<script setup lang="ts">
import { APP_EVENTS } from '../util/app-events'
import { computed, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, watch } from 'vue'
import {
    looseAlbumRootPath,
    type AlbumSummary,
    type AssetSummary,
    type StorageInfo,
    type TagSummary,
} from '../contracts'
import { PxDialog, PxIcon, PxIconButton, PxPageHeader, PxSwitch } from '../design-system'
import { localizeMessageText } from '../util/system-message'
import { warmThumbnails } from '../util/api/system'
import {
    pixivDashboardShortcuts,
    pixivDashboardStats,
    pixivStorageSegmentValues,
} from '../pixiv/module'

/** PxIcon 接受的图标名类型。 */
type PxIconName = InstanceType<typeof PxIcon>['$props']['name']

/**
 * 把内置模块的字符串图标名收敛为 PxIcon 的联合类型。
 *
 * @param value 图标名
 * @returns 图标名
 */
function asIcon(value: string): PxIconName {
    return value as PxIconName
}
import { useDashboardLayout } from '../util/dashboard-layout'
import { useDashboardSummary, type DashboardSummary } from '../util/dashboard-summary'
import { useMessagesStore } from '../util/messages-store'
import { useTaskIndicator } from '../util/task-indicator'
import { formatBytes, formatDateTime } from '../util/format'
import { t } from '../util/i18n'
import { requestOpenAlbumById, requestOpenAsset, type ShellView } from '../util/navigation'
import { resetScrollTop, useNavHome } from '../util/use-nav-home'
import { pickThumbnailSize, pickThumbUrl, useDevicePixelRatio } from '../util/thumbnail-lod'

/**
 * 应用首页。
 *
 * 汇总相册、图库、Pixiv、任务与消息的当前状态，并提供常用入口；
 * 数据全部来自已有只读接口，不新增后台轮询，只在进入页面与系统唤醒时刷新。
 */
const props = defineProps<{
    /** 引擎是否就绪 */
    ready: boolean
}>()

/** 组件事件。 */
const emit = defineEmits<{
    /** 请求切换视图 */
    navigate: [view: ShellView]
}>()

/** 首页整页滚动容器：侧栏回到首页时复位到顶部。 */
const pageRef = ref<HTMLElement | null>(null)

/** 首页汇总：统计口径与刷新节奏都在组合式里，页面只做展示。 */
const { summary, stats, pixivStats, recentMessages, version, loading, error } =
    useDashboardSummary()
/** 未读数。 */
const { unread } = useMessagesStore()
/** 进行中任务。 */
const { activeTasks, refresh: refreshTasks } = useTaskIndicator()

/** 首页卡片布局与个性化。 */
const { visible, hidden, order, toggleCard, moveCard, reset } = useDashboardLayout()

// Pixiv 模块切换后补读其统计数字：首轮汇总可能发生在开关生效之前。
watch(
    () => pixivDashboardStats.value.map((stat) => stat.key).join('|'),
    () => {
        if (props.ready) {
            void summary.ensure({ force: true })
        }
    },
)
/** 个性化面板是否打开。 */
const customizeOpen = ref(false)
/** 已加载失败的缩略图键：失败后退回占位，避免卡片留下破图。 */
const failedThumbs = ref<Set<string>>(new Set())
/** 缩略图版本号：预热生成新图后递增，让卡片重新取图。 */
const thumbRevision = ref(0)

/**
 * 记录缩略图加载失败。
 *
 * @param key 资产 ID 或相册封面键
 * @returns 无
 */
function markThumbFailed(key: string): void {
    const next = new Set(failedThumbs.value)
    next.add(key)
    failedThumbs.value = next
}

/**
 * 关闭个性化面板并恢复默认布局。
 *
 * @returns 无
 */
function closeCustomizeAndReset(): void {
    customizeOpen.value = false
    reset()
}

/** 最近相册。 */
const albumItems = computed<AlbumSummary[]>(() => summary.data.value?.albumItems ?? [])
/** 最近添加的媒体。 */
const recentAssets = computed<AssetSummary[]>(() => summary.data.value?.recentAssets ?? [])
/** 存储信息。 */
const storageInfo = computed<StorageInfo | null>(() => summary.data.value?.storage ?? null)
/** 常用标签。 */
const topTags = computed<TagSummary[]>(() => summary.data.value?.topTags ?? [])
/** 全局相册：相册列表第一项固定是它；找不到时退回相册页。 */
const globalAlbum = computed<AlbumSummary | null>(
    () =>
        albumItems.value.find(
            (album) => album.kind === 'linked' && album.rootPath === looseAlbumRootPath,
        ) ?? null,
)

/** 当前 DPR，用于给卡片缩略图选档。 */
const devicePixelRatio = useDevicePixelRatio()
/** 相册封面档位。 */
const albumCoverSize = computed(() => pickThumbnailSize(devicePixelRatio.value, 160))
/** 媒体缩略图档位。 */
const assetThumbSize = computed(() => pickThumbnailSize(devicePixelRatio.value, 160))

/** 存储卡片的分段。 */
const storageSegments = computed(() => {
    const info = storageInfo.value
    if (!info || info.totalBytes <= 0) {
        return []
    }
    const segments = [
        { key: 'thumb', bytes: info.thumbBytes, className: 'storage__seg--thumb' },
        { key: 'remote', bytes: info.remoteBytes, className: 'storage__seg--remote' },
        ...pixivStorageSegmentValues(info).map((entry) => ({
            key: entry.segment.key,
            bytes: entry.bytes,
            className: `storage__seg--${entry.segment.key}`,
        })),
    ]
    return segments.filter((segment) => segment.bytes > 0)
})

/**
 * 取相册封面地址。
 *
 * @param album 相册摘要
 * @returns 签名封面地址；没有封面时为 null
 */
function albumCover(album: AlbumSummary): string | null {
    const url = pickThumbUrl(
        { thumbUrl: album.coverUrl, thumbUrls: album.coverUrls ?? null },
        albumCoverSize.value,
    )
    return url === null || thumbRevision.value === 0
        ? url
        : `${url}&v=${String(thumbRevision.value)}`
}

/**
 * 取媒体缩略图地址。
 *
 * @param asset 资产摘要
 * @returns 签名缩略图地址；没有缩略图时为 null
 */
function assetThumb(asset: AssetSummary): string | null {
    const url = pickThumbUrl(asset, assetThumbSize.value)
    return url === null || thumbRevision.value === 0
        ? url
        : `${url}&v=${String(thumbRevision.value)}`
}

/**
 * 计算存储分段宽度百分比。
 *
 * @param bytes 分段字节数
 * @returns 0–100 的百分比
 */
function storagePercent(bytes: number): number {
    const total = storageInfo.value?.totalBytes ?? 0
    return total > 0 ? Math.round((bytes / total) * 1000) / 10 : 0
}

/**
 * 打开最近相册。
 *
 * @param album 相册摘要
 * @returns 无
 */
function openAlbum(album: AlbumSummary): void {
    requestOpenAlbumById(album.id)
}

/**
 * 打开最近添加的媒体。
 *
 * @param asset 资产摘要
 * @returns 无
 */
function openAsset(asset: AssetSummary): void {
    requestOpenAsset(asset.albumId, asset.seq)
}

/**
 * 打开全局相册；导航缓存里没有时退回相册列表。
 *
 * @returns 无
 */
function openGlobalAlbum(): void {
    if (globalAlbum.value) {
        requestOpenAlbumById(globalAlbum.value.id)
        return
    }
    emit('navigate', 'albums')
}

/**
 * 预热首页卡片用到的缩略图。
 *
 * 卡片只展示少量图片，按相册分组一次性预热，避免缩略图缺失时显示占位。
 *
 * @param data 首页汇总
 * @returns 无
 */
async function warmDashboardThumbs(data: DashboardSummary): Promise<void> {
    let generated = 0
    const groups = new Map<string, number[]>()
    for (const asset of data.recentAssets) {
        const seqs = groups.get(asset.albumId) ?? []
        seqs.push(asset.seq)
        groups.set(asset.albumId, seqs)
    }
    for (const [albumId, seqs] of groups) {
        try {
            generated += (await warmThumbnails(albumId, assetThumbSize.value, seqs)).queued
        } catch {
            // 预热失败退回占位图
        }
    }
    for (const album of data.albumItems) {
        if (!album.coverSeq) {
            continue
        }
        if (album.kind === 'linked' && album.rootPath === looseAlbumRootPath) {
            continue
        }
        try {
            generated += (await warmThumbnails(album.id, albumCoverSize.value, [album.coverSeq]))
                .queued
        } catch {
            // 封面预热失败退回占位图
        }
    }
    if (generated > 0) {
        failedThumbs.value = new Set()
        thumbRevision.value += 1
    }
}

/**
 * 读取首页数据。
 *
 * @param force 是否强制刷新
 * @returns 无
 */
async function load(force = false): Promise<void> {
    if (!props.ready) {
        return
    }
    const data = await summary.ensure({ force })
    if (data) {
        unread.value = data.unread
        void warmDashboardThumbs(data)
    }
    await refreshTasks()
}

/** 统计卡：内置 + Pixiv 模块。 */
const statCards = computed(() => [
    {
        key: 'albums',
        label: t('dashboard.stat.albums'),
        value: stats.value.albums,
        view: 'albums' as ShellView,
        icon: 'folder',
    },
    ...pixivDashboardStats.value.map((stat) => ({
        key: stat.key,
        label: t(stat.labelKey),
        value: pixivStats.value[stat.key] ?? 0,
        view: stat.view,
        icon: stat.icon,
    })),
    {
        key: 'tasks',
        label: t('dashboard.stat.tasks'),
        value: stats.value.tasks,
        view: 'tasks' as ShellView,
        icon: 'tasks',
    },
    {
        key: 'messages',
        label: t('dashboard.stat.messages'),
        value: unread.value,
        view: 'messages' as ShellView,
        icon: 'message',
    },
])

/** 快捷入口：内置 + Pixiv 模块。 */
const shortcuts = computed(() => {
    const items: {
        key: string
        label: string
        hint: string
        view: ShellView
        icon: string
    }[] = [
        {
            key: 'albums',
            label: t('dashboard.shortcut.albums'),
            hint: t('dashboard.shortcut.albumsHint'),
            view: 'albums',
            icon: 'folder',
        },
        ...pixivDashboardShortcuts.value.map((shortcut) => ({
            key: shortcut.key,
            label: t(shortcut.labelKey),
            hint: t(shortcut.hintKey),
            view: shortcut.view,
            icon: shortcut.icon,
        })),
        {
            key: 'tasks',
            label: t('dashboard.shortcut.tasks'),
            hint: t('dashboard.shortcut.tasksHint'),
            view: 'tasks',
            icon: 'tasks',
        },
        {
            key: 'messages',
            label: t('dashboard.shortcut.messages'),
            hint: t('dashboard.shortcut.messagesHint'),
            view: 'messages',
            icon: 'message',
        },
        {
            key: 'settings',
            label: t('dashboard.shortcut.settings'),
            hint: t('dashboard.shortcut.settingsHint'),
            view: 'settings',
            icon: 'settings',
        },
    ]
    return items
})

/**
 * 格式化消息时间。
 *
 * @param value 时间戳
 * @returns 本地时间
 */
function formatTime(value: number): string {
    return formatDateTime(value)
}

/**
 * 系统唤醒后刷新一次。
 *
 * @returns 无
 */
function onResume(): void {
    void load()
}

watch(
    () => props.ready,
    (ready) => {
        if (ready) {
            void load()
        }
    },
    { immediate: true },
)

// 侧栏点击「首页」：从任意滚动位置回到页面顶部。
useNavHome({
    view: 'dashboard',
    reset: () => resetScrollTop(() => pageRef.value),
})

onMounted(() => {
    window.addEventListener(APP_EVENTS.resume, onResume)
})

onActivated(() => {
    // 缓存页切回来时补一次刷新：离开期间导入、任务与消息都可能已经变化。
    window.addEventListener(APP_EVENTS.resume, onResume)
    void load()
})

onDeactivated(() => {
    window.removeEventListener(APP_EVENTS.resume, onResume)
})

onBeforeUnmount(() => {
    window.removeEventListener(APP_EVENTS.resume, onResume)
})
</script>

<template>
    <section ref="pageRef" class="dashboard px-page-scroll">
        <PxPageHeader :title="t('dashboard.title')" :subtitle="t('dashboard.subtitle')">
            <template #actions>
                <span v-if="version" class="dashboard__version">{{
                    t('dashboard.version', { version })
                }}</span>
                <PxIconButton :label="t('dashboard.customize')" @click="customizeOpen = true">
                    <PxIcon name="settings" :size="16" />
                </PxIconButton>
                <PxIconButton :label="t('common.refresh')" :loading="loading" @click="load(true)">
                    <PxIcon name="refresh" :size="16" />
                </PxIconButton>
            </template>
        </PxPageHeader>

        <p v-if="error" class="dashboard__error" role="alert">{{ error }}</p>

        <ul class="dashboard__stats">
            <template v-for="card in statCards" :key="card.key">
                <li>
                    <button
                        type="button"
                        class="stat-card px-panel"
                        @click="emit('navigate', card.view)"
                    >
                        <span class="stat-card__icon">
                            <PxIcon :name="asIcon(card.icon)" :size="20" />
                        </span>
                        <span class="stat-card__body">
                            <span class="stat-card__value">{{ card.value }}</span>
                            <span class="stat-card__label">{{ card.label }}</span>
                        </span>
                    </button>
                </li>
            </template>
        </ul>

        <p v-if="visible.length === 0" class="dashboard__all-hidden" role="status">
            {{ t('dashboard.allHidden') }}
        </p>
        <div v-else class="dashboard__cards">
            <section
                v-for="key in visible"
                :key="key"
                class="px-panel dashboard__card"
                :class="{ 'dashboard__card--full': key === 'shortcuts' || key === 'tags' }"
            >
                <header class="dashboard__card-head">
                    <h2 class="dashboard__heading">{{ t(`dashboard.card.${key}`) }}</h2>
                    <PxIconButton
                        v-if="key === 'recentAssets' || key === 'recentAlbums'"
                        size="small"
                        type="text"
                        :label="t('dashboard.viewAll')"
                        @click="emit('navigate', 'albums')"
                    >
                        <PxIcon name="next" :size="16" />
                    </PxIconButton>
                    <PxIconButton
                        v-else-if="key === 'messages'"
                        size="small"
                        type="text"
                        :label="t('dashboard.viewAll')"
                        @click="emit('navigate', 'messages')"
                    >
                        <PxIcon name="next" :size="16" />
                    </PxIconButton>
                    <PxIconButton
                        v-else-if="key === 'storage'"
                        size="small"
                        type="text"
                        :label="t('dashboard.manage')"
                        @click="emit('navigate', 'settings')"
                    >
                        <PxIcon name="settings" :size="16" />
                    </PxIconButton>
                    <PxIconButton
                        v-else-if="key === 'tags'"
                        size="small"
                        type="text"
                        :label="t('dashboard.viewAll')"
                        @click="openGlobalAlbum"
                    >
                        <PxIcon name="next" :size="16" />
                    </PxIconButton>
                </header>

                <template v-if="key === 'recentAssets'">
                    <p v-if="recentAssets.length === 0" class="dashboard__empty">
                        {{ t('dashboard.emptyRecentAssets') }}
                    </p>
                    <div v-else class="asset-strip">
                        <button
                            v-for="asset in recentAssets"
                            :key="asset.id"
                            type="button"
                            class="asset-thumb"
                            :title="asset.filename"
                            @click="openAsset(asset)"
                        >
                            <img
                                v-if="assetThumb(asset) && !failedThumbs.has(asset.id)"
                                class="asset-thumb__image"
                                :src="assetThumb(asset) ?? ''"
                                alt=""
                                loading="lazy"
                                decoding="async"
                                draggable="false"
                                @error="markThumbFailed(asset.id)"
                            />
                            <span v-else class="asset-thumb__fallback">
                                <PxIcon name="picture" :size="16" />
                            </span>
                            <span class="asset-thumb__name">{{ asset.filename }}</span>
                        </button>
                    </div>
                </template>

                <template v-else-if="key === 'recentAlbums'">
                    <p v-if="albumItems.length === 0" class="dashboard__empty">
                        {{ t('dashboard.emptyRecentAlbums') }}
                    </p>
                    <ul v-else class="dashboard__album-list">
                        <li v-for="album in albumItems" :key="album.id">
                            <button type="button" class="album-row" @click="openAlbum(album)">
                                <span class="album-row__cover">
                                    <img
                                        v-if="
                                            albumCover(album) &&
                                            !failedThumbs.has(`album:${album.id}`)
                                        "
                                        :src="albumCover(album) ?? ''"
                                        alt=""
                                        loading="lazy"
                                        decoding="async"
                                        @error="markThumbFailed(`album:${album.id}`)"
                                    />
                                    <PxIcon v-else name="folder" :size="16" />
                                </span>
                                <span class="album-row__meta">
                                    <span class="album-row__name">{{ album.name }}</span>
                                    <span class="album-row__count">
                                        {{ t('dashboard.assetCount', { count: album.assetCount }) }}
                                    </span>
                                </span>
                                <PxIcon name="next" :size="14" />
                            </button>
                        </li>
                    </ul>
                </template>

                <template v-else-if="key === 'shortcuts'">
                    <div class="dashboard__grid">
                        <button
                            v-for="item in shortcuts"
                            :key="item.key"
                            type="button"
                            class="shortcut"
                            @click="emit('navigate', item.view)"
                        >
                            <span class="shortcut__icon">
                                <PxIcon :name="asIcon(item.icon)" :size="20" />
                            </span>
                            <span class="shortcut__body">
                                <span class="shortcut__label">{{ item.label }}</span>
                                <span class="shortcut__hint">{{ item.hint }}</span>
                            </span>
                            <PxIcon name="next" :size="14" />
                        </button>
                    </div>
                </template>

                <template v-else-if="key === 'messages'">
                    <p v-if="recentMessages.length === 0" class="dashboard__empty">
                        {{ t('dashboard.noMessages') }}
                    </p>
                    <ul v-else class="dashboard__message-list">
                        <li v-for="message in recentMessages" :key="message.id">
                            <button
                                type="button"
                                class="dashboard__message"
                                @click="emit('navigate', 'messages')"
                            >
                                <span
                                    class="dashboard__message-dot"
                                    :class="{ 'dashboard__message-dot--on': !message.read }"
                                />
                                <span class="dashboard__message-body">
                                    <span class="dashboard__message-title">{{
                                        localizeMessageText(message.title)
                                    }}</span>
                                    <span class="dashboard__message-time">{{
                                        formatTime(message.createdAt)
                                    }}</span>
                                </span>
                            </button>
                        </li>
                    </ul>
                    <p class="dashboard__tasks-hint">
                        {{ t('dashboard.activeTasks', { count: activeTasks.length }) }}
                    </p>
                </template>

                <template v-else-if="key === 'storage'">
                    <p v-if="!storageInfo" class="dashboard__empty">
                        {{ t('common.loading') }}
                    </p>
                    <template v-else>
                        <p class="storage__total">
                            {{
                                t('dashboard.storageTotal', {
                                    size: formatBytes(storageInfo.totalBytes),
                                })
                            }}
                        </p>
                        <div v-if="storageSegments.length > 0" class="storage__bar">
                            <span
                                v-for="segment in storageSegments"
                                :key="segment.key"
                                class="storage__seg"
                                :class="segment.className"
                                :style="{ width: `${storagePercent(segment.bytes)}%` }"
                            />
                        </div>
                        <ul class="storage__legend">
                            <li>
                                <span class="storage__dot storage__seg--thumb" />
                                <span>{{ t('dashboard.storageThumb') }}</span>
                                <span class="storage__value">{{
                                    formatBytes(storageInfo.thumbBytes)
                                }}</span>
                            </li>
                            <li>
                                <span class="storage__dot storage__seg--remote" />
                                <span>{{ t('dashboard.storageRemote') }}</span>
                                <span class="storage__value">{{
                                    formatBytes(storageInfo.remoteBytes)
                                }}</span>
                            </li>
                            <li>
                                <span class="storage__dot storage__seg--pixiv" />
                                <span>{{ t('dashboard.storagePixiv') }}</span>
                                <span class="storage__value">{{
                                    formatBytes(storageInfo.pixivBytes)
                                }}</span>
                            </li>
                        </ul>
                    </template>
                </template>

                <template v-else>
                    <p v-if="topTags.length === 0" class="dashboard__empty">
                        {{ t('dashboard.emptyTags') }}
                    </p>
                    <div v-else class="tag-cloud">
                        <button
                            v-for="tag in topTags"
                            :key="tag.id"
                            type="button"
                            class="tag-cloud__chip"
                            :title="tag.displayName"
                            @click="openGlobalAlbum"
                        >
                            <span
                                v-if="tag.color"
                                class="tag-cloud__dot"
                                :style="{ backgroundColor: tag.color }"
                            />
                            <span class="tag-cloud__name">{{ tag.displayName }}</span>
                            <span class="tag-cloud__count">{{ tag.assetCount }}</span>
                        </button>
                    </div>
                </template>
            </section>
        </div>

        <PxDialog
            :open="customizeOpen"
            :title="t('dashboard.customizeTitle')"
            :ok-text="t('dashboard.customizeDone')"
            :cancel-text="t('dashboard.resetLayout')"
            @confirm="customizeOpen = false"
            @cancel="closeCustomizeAndReset"
        >
            <div class="customize">
                <p class="customize__hint">{{ t('dashboard.customizeHint') }}</p>
                <ul class="customize__list">
                    <li v-for="(key, index) in order" :key="key" class="customize__row">
                        <span class="customize__label">{{ t(`dashboard.card.${key}`) }}</span>
                        <span class="customize__actions">
                            <button
                                type="button"
                                class="customize__move"
                                :disabled="index === 0"
                                :aria-label="t('dashboard.moveUp')"
                                :title="t('dashboard.moveUp')"
                                @click="moveCard(key, -1)"
                            >
                                ↑
                            </button>
                            <button
                                type="button"
                                class="customize__move"
                                :disabled="index === order.length - 1"
                                :aria-label="t('dashboard.moveDown')"
                                :title="t('dashboard.moveDown')"
                                @click="moveCard(key, 1)"
                            >
                                ↓
                            </button>
                            <PxSwitch
                                :model-value="!hidden.includes(key)"
                                :aria-label="t(`dashboard.card.${key}`)"
                                @update:model-value="toggleCard(key)"
                            />
                        </span>
                    </li>
                </ul>
            </div>
        </PxDialog>
    </section>
</template>

<style scoped src="./dashboard-view.css"></style>
