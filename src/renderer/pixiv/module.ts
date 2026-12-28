import { computed, defineAsyncComponent } from 'vue'
import type { Component } from 'vue'
import type { AlbumSummary, AssetSummary, StorageInfo } from '../contracts'
import PxPixivLogo from '../design-system/components/PxPixivLogo.vue'
import { registerMessages } from '../util/i18n'
// Pixiv 视图、设置与查看器面板均按需加载，主应用首屏不为它们付出解析成本。
const PixivCachePanel = defineAsyncComponent(
    () => import('./components/settings/PixivCachePanel.vue'),
)
const SettingsPixivPanel = defineAsyncComponent(
    () => import('./components/settings/SettingsPixivPanel.vue'),
)
const ViewerPixivPanel = defineAsyncComponent(
    () => import('./components/viewer/ViewerPixivPanel.vue'),
)
import { pixivMessages } from './lib/messages'
import { extractIllustId, illustPageUrl } from './lib/pixiv-detect'
import { mergePixivPages } from './lib/pixiv-merge'
const PixivView = defineAsyncComponent(() => import('./views/PixivView.vue'))

registerMessages('pixiv', pixivMessages)

/** 查看器扩展面板上下文。 */
export interface PixivPanelContext {
    /** 相册 ID；独立文件查看器未入库时为 undefined */
    albumId?: number
    /** 资产序号；未入库时为 undefined */
    seq?: number
    /** 资产文件名（含扩展名） */
    filename: string
    /** 资产种类 */
    kind?: string
}

/** Pixiv 查看器面板定义。 */
export interface PixivViewerPanel {
    /** 面板键 */
    key: string
    /** 面板标题语言键 */
    labelKey: string
    /** 排序 */
    order: number
    /** 面板组件 */
    component: Component
    /** 面板内的多个子页 */
    pages?: readonly { key: string; labelKey: string; order?: number }[]
    /**
     * 判断是否对该资产提供面板。
     *
     * @param ctx 资产上下文
     * @returns 提供面板时为 true
     */
    match(ctx: PixivPanelContext): boolean
}

/** Pixiv 批量动作定义。 */
export interface PixivBatchAction {
    /** 操作键 */
    key: string
    /** 文案语言键 */
    labelKey: string
    /** 图标名 */
    icon: string
    /** 排序 */
    order?: number
    /**
     * 判断当前选择是否可用。
     *
     * @param ctx 相册 ID 与选中资产序号
     * @returns 可用时为 true
     */
    available(ctx: { albumId: number; seqs: number[] }): Promise<boolean>
    /**
     * 执行批量操作。
     *
     * @param ctx 相册 ID 与选中资产序号
     * @returns 无
     */
    run(ctx: { albumId: number; seqs: number[] }): Promise<void>
}

const views = [
    {
        key: 'pixiv',
        labelKey: 'nav.pixiv',
        icon: 'pixiv',
        iconComponent: PxPixivLogo,
        order: 10,
        component: PixivView,
    },
]
const settingsPanels = [
    {
        key: 'pixiv',
        labelKey: 'settings.category.pixiv',
        category: 'pixiv',
        order: 20,
        component: SettingsPixivPanel,
    },
]
const viewerPanels: PixivViewerPanel[] = [
    {
        key: 'pixiv',
        labelKey: 'pixiv.panel.title',
        order: 10,
        component: ViewerPixivPanel,
        match: (ctx) => ctx.kind !== 'video' && extractIllustId(ctx.filename) !== null,
    },
]
const dashboardStats = [
    {
        key: 'pixiv',
        labelKey: 'dashboard.stat.pixiv',
        icon: 'pixiv',
        view: 'pixiv',
        order: 10,
        // 仪表盘统计首次进入时才加载 Pixiv API，避免主应用首屏静态拖入整套路由契约。
        count: async () =>
            (await import('./api/pixiv')).listPixivWorks({ limit: 1 }).then((page) => page.total),
    },
]
const dashboardShortcuts = [
    {
        key: 'pixiv',
        labelKey: 'dashboard.shortcut.pixiv',
        hintKey: 'dashboard.shortcut.pixivHint',
        icon: 'pixiv',
        view: 'pixiv',
        order: 10,
    },
]
const storageSegments = [
    {
        key: 'pixiv',
        labelKey: 'dashboard.storage.pixiv',
        bytes: (info: StorageInfo) => info.pixivBytes,
    },
]
const storagePanels = [{ key: 'pixiv', component: PixivCachePanel }]
const assetMenuItems = [
    {
        key: 'open-pixiv',
        labelKey: 'menu.openPixiv',
        when: ({ asset }: { album: AlbumSummary | null; asset: AssetSummary }) =>
            extractIllustId(asset.filename) !== null,
        run: async ({ asset }: { album: AlbumSummary | null; asset: AssetSummary }) => {
            const illustId = extractIllustId(asset.filename)
            if (illustId) {
                await window.picturex.app.openExternal(illustPageUrl(illustId))
            }
        },
    },
]
const batchActions: PixivBatchAction[] = []
const assetGroups = [{ key: 'multi-page', group: mergePixivPages }]
const albumBadges: {
    key: string
    labelKey: string
    icon: string
    match(album: AlbumSummary): boolean
}[] = []

/** Pixiv 视图：关闭时为空。 */
export const pixivViews = computed(() => views)

/** Pixiv 设置面板：关闭时为空。 */
export const pixivSettingsPanels = computed(() => settingsPanels)

/** Pixiv 查看器面板：关闭时为空。 */
const pixivViewerPanels = computed(() => viewerPanels)

/**
 * 判断视图键是否由 Pixiv 提供。
 *
 * @param key 视图键
 * @returns 启用 Pixiv 且键匹配时为 true
 */
export function isPixivView(key: string): boolean {
    return pixivViews.value.some((view) => view.key === key)
}

/** Pixiv 仪表盘统计：关闭时为空。 */
export const pixivDashboardStats = computed(() => dashboardStats)

/** Pixiv 仪表盘快捷入口：关闭时为空。 */
export const pixivDashboardShortcuts = computed(() => dashboardShortcuts)

/** Pixiv 存储分段：关闭时为空。 */
const pixivStorageSegments = computed(() => storageSegments)

/** Pixiv 存储面板：关闭时为空。 */
export const pixivStoragePanels = computed(() => storagePanels)

/** Pixiv 批量操作：关闭时为空。 */
export const pixivBatchActions = computed(() => batchActions)

/** Pixiv 资产右键菜单：关闭时为空。 */
export const pixivAssetMenuItems = computed(() => assetMenuItems)

/** Pixiv 相册角标：关闭时为空。 */
const pixivAlbumBadges = computed(() => albumBadges)

/**
 * 依次应用 Pixiv 的资产分组。
 *
 * @param items 原始资产
 * @returns 分组后的资产
 */
export function groupPixivAssets(items: readonly AssetSummary[]): AssetSummary[] {
    let current = items as AssetSummary[]
    for (const group of assetGroups) {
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
export function matchedPixivViewerPanels(ctx: PixivPanelContext): PixivViewerPanel[] {
    return pixivViewerPanels.value.filter((panel) => panel.match(ctx))
}

/**
 * 取当前相册匹配的角标。
 *
 * @param album 相册
 * @returns 匹配的角标
 */
export function matchedPixivAlbumBadges(album: AlbumSummary) {
    return pixivAlbumBadges.value.filter((badge) => badge.match(album))
}

/**
 * 取当前存储信息下的 Pixiv 分段。
 *
 * @param info 存储信息
 * @returns 非零字节的分段
 */
export function pixivStorageSegmentValues(info: StorageInfo) {
    return pixivStorageSegments.value
        .map((segment) => ({ segment, bytes: segment.bytes(info) }))
        .filter((entry) => entry.bytes > 0)
}
