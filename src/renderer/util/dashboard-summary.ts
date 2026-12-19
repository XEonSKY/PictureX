/**
 * 首页汇总数据。
 *
 * 汇总要尽量显示已有数据：单项失败不抛出，而是置 partial，把「数字可能偏小」说出来。
 * 统计口径与刷新节奏都在这里，页面只负责展示与跳转。
 */
import { computed, type ComputedRef } from 'vue'
import type {
    AlbumSummary,
    AssetSummary,
    StorageInfo,
    SystemMessage,
    TagSummary,
} from '../contracts'
import { listAlbums } from './api/albums'
import { listLibraryAssets } from './api/assets'
import { listSystemMessages } from './api/messages'
import { getStorageInfo } from './api/system'
import { listGlobalTags } from './api/tags'
import { getSystemInfo, listTasks } from './engine'
import { t } from './i18n'
import { pixivDashboardStats } from '../pixiv/module'
import { createResource, type Resource } from './resource'

/** 首页汇总数据。 */
export interface DashboardSummary {
    /** 内置统计卡数字 */
    stats: { albums: number; library: number; tasks: number }
    /** Pixiv 统计卡数字：模块键 → 数量 */
    pixivStats: Record<string, number>
    /** 最近相册（含置顶的全局相册） */
    albumItems: AlbumSummary[]
    /** 最近添加的媒体 */
    recentAssets: AssetSummary[]
    /** 存储与缓存占用 */
    storage: StorageInfo | null
    /** 资产数最高的标签 */
    topTags: TagSummary[]
    /** 最近消息 */
    recentMessages: SystemMessage[]
    /** 未读数 */
    unread: number
    /** 应用版本 */
    version: string
    /** 是否有请求失败（统计可能偏小） */
    partial: boolean
}

/** 首页汇总状态。 */
export interface DashboardSummaryState {
    /** 汇总资源：刷新、失效与原始数据都在这里。 */
    readonly summary: Resource<DashboardSummary>
    /** 统计数据。 */
    readonly stats: ComputedRef<{ albums: number; library: number; tasks: number }>
    /** Pixiv 统计数字。 */
    readonly pixivStats: ComputedRef<Record<string, number>>
    /** 最近消息。 */
    readonly recentMessages: ComputedRef<SystemMessage[]>
    /** 应用版本。 */
    readonly version: ComputedRef<string>
    /** 加载中：首次没有数据时才算加载。 */
    readonly loading: ComputedRef<boolean>
    /** 错误文案：请求错误优先，其次提示统计可能偏小。 */
    readonly error: ComputedRef<string | null>
}

/**
 * 读取首页汇总。
 *
 * 单项失败不抛出，而是置 partial：首页要尽量显示已有数据，同时把「数字可能偏小」说出来。
 *
 * @returns 汇总数据
 */
async function fetchSummary(): Promise<DashboardSummary> {
    const [albums, library, tasks, messages, info, storage, tags] = await Promise.all([
        // 首页只展示 4 张相册卡与 8 条最近媒体，limit 直接收窄；
        // 统计卡用 total，不再依赖 items.length。
        listAlbums({ limit: 4 }).catch(() => null),
        listLibraryAssets({ limit: 8 }).catch(() => null),
        // 任务卡统计运行中状态数，需要较大的窗口才能不偏小。
        listTasks(undefined, undefined, 100).catch(() => null),
        listSystemMessages({ limit: 3 }).catch(() => null),
        getSystemInfo().catch(() => null),
        getStorageInfo().catch(() => null),
        listGlobalTags({ limit: 6, sort: 'count' }).catch(() => null),
    ])
    const pixivStats: Record<string, number> = {}
    await Promise.all(
        pixivDashboardStats.value.map(async (stat) => {
            pixivStats[stat.key] = await stat.count().catch(() => 0)
        }),
    )
    return {
        stats: {
            albums: albums?.total ?? 0,
            library: library?.total ?? 0,
            tasks:
                tasks?.items.filter((task) =>
                    ['pending', 'running', 'paused'].includes(task.status),
                ).length ?? 0,
        },
        pixivStats,
        albumItems: albums?.items.slice(0, 4) ?? [],
        recentAssets: library?.items.slice(0, 8) ?? [],
        storage,
        topTags: tags?.items ?? [],
        recentMessages: messages?.items ?? [],
        unread: messages?.unread ?? 0,
        version: info?.version ?? '',
        partial: [albums, library, tasks, messages, storage, tags].some((value) => value === null),
    }
}

/**
 * 创建首页汇总状态。
 *
 * @returns 汇总状态
 */
export function useDashboardSummary(): DashboardSummaryState {
    /** 首页汇总缓存；任务完成等写操作后由 App 失效。 */
    const summary = createResource<DashboardSummary>('dashboard.summary', fetchSummary)
    const stats = computed(() => summary.data.value?.stats ?? { albums: 0, library: 0, tasks: 0 })
    const pixivStats = computed<Record<string, number>>(() => summary.data.value?.pixivStats ?? {})
    const recentMessages = computed<SystemMessage[]>(() => summary.data.value?.recentMessages ?? [])
    const version = computed(() => summary.data.value?.version ?? '')
    const loading = computed(() => summary.loading.value && !summary.loaded())
    const error = computed<string | null>(() => {
        if (summary.error.value) {
            return summary.error.value
        }
        return summary.data.value?.partial === true ? t('dashboard.loadPartial') : null
    })
    return { summary, stats, pixivStats, recentMessages, version, loading, error }
}
