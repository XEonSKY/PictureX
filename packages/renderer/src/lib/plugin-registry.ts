import { computed, ref } from 'vue'
import type { AlbumSummary, AssetSummary, StorageInfo } from '@picturex/contracts'
import type {
    RendererAlbumBadgeContribution,
    RendererAlbumPanelContribution,
    RendererAssetBadgeContribution,
    RendererAssetGroupContribution,
    RendererAssetMenuContribution,
    RendererBatchActionContribution,
    RendererDashboardShortcutContribution,
    RendererDashboardStatContribution,
    RendererPanelContext,
    RendererPluginContribution,
    RendererSettingsPanelContribution,
    RendererStoragePanelContribution,
    RendererStorageSegmentContribution,
    RendererViewContribution,
    RendererViewerPanelContribution,
} from '@picturex/plugin-api'
import { registerMessages, unregisterMessages } from './i18n'

/** 已注册插件的贡献表。 */
const contributions = new Map<string, RendererPluginContribution>()

/** 变更序号：驱动所有派生集合重新计算。 */
const revision = ref(0)

/**
 * 按排序字段升序取贡献集合。
 *
 * 未声明排序的按注册顺序排在后面，保持稳定。
 *
 * @param pick 从单个插件中取出某类贡献
 * @returns 合并排序后的贡献
 */
function collect<T extends { readonly order?: number }>(
    pick: (contribution: RendererPluginContribution) => readonly T[] | undefined,
): T[] {
    void revision.value
    const items: T[] = []
    for (const contribution of contributions.values()) {
        items.push(...(pick(contribution) ?? []))
    }
    return items
        .map((item, index) => ({ item, index }))
        .sort((left, right) => {
            const diff = (left.item.order ?? 0) - (right.item.order ?? 0)
            return diff === 0 ? left.index - right.index : diff
        })
        .map((entry) => entry.item)
}

/**
 * 注册渲染层插件贡献。
 *
 * 同一标识重复注册时覆盖旧贡献；已注册的语言包同步替换。
 *
 * @param contribution 插件贡献
 * @returns 无
 */
export function registerRendererPlugin(contribution: RendererPluginContribution): void {
    contributions.set(contribution.id, contribution)
    if (contribution.messages) {
        registerMessages(contribution.id, contribution.messages)
    }
    revision.value += 1
}

/**
 * 注销渲染层插件贡献。
 *
 * @param id 插件标识
 * @returns 无
 */
export function unregisterRendererPlugin(id: string): void {
    if (!contributions.delete(id)) {
        return
    }
    unregisterMessages(id)
    revision.value += 1
}

/**
 * 判断插件是否已注册。
 *
 * @param id 插件标识
 * @returns 已注册时为 true
 */
export function isRendererPluginRegistered(id: string): boolean {
    return contributions.has(id)
}

/** 清空全部注册项，供测试使用。 */
export function resetPluginRegistry(): void {
    for (const id of contributions.keys()) {
        unregisterMessages(id)
    }
    contributions.clear()
    revision.value += 1
}

/** 插件视图。 */
export const pluginViews = computed<RendererViewContribution[]>(() => collect((item) => item.views))

/** 插件导航项：只取带图标的视图。 */
export const pluginNavItems = computed(() =>
    pluginViews.value
        .filter((view) => view.icon !== undefined || view.iconComponent !== undefined)
        .map((view) => ({
            key: view.key,
            icon: view.icon ?? '',
            iconComponent: view.iconComponent,
            labelKey: view.labelKey,
        })),
)

/** 插件设置面板。 */
export const pluginSettingsPanels = computed<RendererSettingsPanelContribution[]>(() =>
    collect((item) => item.settingsPanels),
)

/** 插件查看器面板。 */
export const pluginViewerPanels = computed<RendererViewerPanelContribution[]>(() =>
    collect((item) => item.viewerPanels),
)

/** 插件仪表盘统计卡。 */
export const pluginDashboardStats = computed<RendererDashboardStatContribution[]>(() =>
    collect((item) => item.dashboardStats),
)

/** 插件仪表盘快捷入口。 */
export const pluginDashboardShortcuts = computed<RendererDashboardShortcutContribution[]>(() =>
    collect((item) => item.dashboardShortcuts),
)

/** 插件存储分段。 */
export const pluginStorageSegments = computed<RendererStorageSegmentContribution[]>(() =>
    collect((item) => item.storageSegments),
)

/** 插件存储分区附加面板。 */
export const pluginStoragePanels = computed<RendererStoragePanelContribution[]>(() =>
    collect((item) => item.storagePanels),
)

/** 插件资产右键菜单。 */
export const pluginAssetMenuItems = computed<RendererAssetMenuContribution[]>(() =>
    collect((item) => item.assetMenuItems),
)

/** 插件批量操作。 */
export const pluginBatchActions = computed<RendererBatchActionContribution[]>(() =>
    collect((item) => item.batchActions),
)

/** 插件资产分组。 */
export const pluginAssetGroups = computed<RendererAssetGroupContribution[]>(() =>
    collect((item) => item.assetGroups),
)

/** 插件相册设置分区。 */
export const pluginAlbumPanels = computed<RendererAlbumPanelContribution[]>(() =>
    collect((item) => item.albumPanels),
)

/** 插件资产角标。 */
export const pluginAssetBadges = computed<RendererAssetBadgeContribution[]>(() =>
    collect((item) => item.assetBadges),
)

/** 插件相册角标。 */
export const pluginAlbumBadges = computed<RendererAlbumBadgeContribution[]>(() =>
    collect((item) => item.albumBadges),
)

/**
 * 依次应用全部资产分组。
 *
 * @param items 原始资产
 * @returns 分组后的资产
 */
export function groupAssets(items: readonly AssetSummary[]): AssetSummary[] {
    let current = items as AssetSummary[]
    for (const group of pluginAssetGroups.value) {
        current = group.group(current)
    }
    return current
}

/**
 * 取当前资产匹配的查看器面板。
 *
 * @param ctx 资产上下文
 * @returns 匹配的面板，按排序
 */
export function matchedViewerPanels(ctx: RendererPanelContext): RendererViewerPanelContribution[] {
    return pluginViewerPanels.value.filter((panel) => panel.match(ctx))
}

/**
 * 判断视图键是否由插件注册。
 *
 * @param key 视图键
 * @returns 已注册时为 true
 */
export function isPluginView(key: string): boolean {
    return pluginViews.value.some((view) => view.key === key)
}

/**
 * 取当前相册匹配的角标。
 *
 * @param album 相册
 * @returns 匹配的角标
 */
export function matchedAlbumBadges(album: AlbumSummary) {
    return pluginAlbumBadges.value.filter((badge) => badge.match(album))
}

/**
 * 取当前资产匹配的角标。
 *
 * @param asset 资产
 * @returns 匹配的角标
 */
export function matchedAssetBadges(asset: AssetSummary) {
    return pluginAssetBadges.value.filter((badge) => badge.match(asset))
}

/**
 * 取当前存储信息下的分段（插件部分）。
 *
 * @param info 存储信息
 * @returns 非零字节的分段
 */
export function pluginStorageSegmentValues(info: StorageInfo) {
    return pluginStorageSegments.value
        .map((segment) => ({ segment, bytes: segment.bytes(info) }))
        .filter((entry) => entry.bytes > 0)
}
