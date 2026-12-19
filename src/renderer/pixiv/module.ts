import { computed } from 'vue'
import type { Component } from 'vue'
import type { AlbumSummary, AssetSummary, StorageInfo } from '../contracts'
import { PxPixivLogo } from '../design-system'
import { registerMessages, t } from '../util/i18n'
import { notifySuccess } from '../util/notify'
import { getAssetPixiv, listPixivWorks } from './api/pixiv'
import { fillPixivPages, hasMissingPixivPages } from './api/pixiv-fill'
import PixivSyncPanel from './components/PixivSyncPanel.vue'
import PixivCachePanel from './components/settings/PixivCachePanel.vue'
import SettingsPixivPanel from './components/settings/SettingsPixivPanel.vue'
import ViewerPixivPanel from './components/viewer/ViewerPixivPanel.vue'
import { pixivMessages } from './lib/messages'
import { extractIllustId, illustPageUrl } from './lib/pixiv-detect'
import { mergePixivPages } from './lib/pixiv-merge'
import PixivView from './views/PixivView.vue'

/** 探测缺页作品时最多读取多少个资产，避免一次选中上千项时打出成批请求。 */
const MAX_FILL_PROBE = 40

registerMessages('pixiv', pixivMessages)

/** 查看器扩展面板上下文。 */
export interface PixivPanelContext {
    /** 相册 ID；独立文件查看器未入库时为 undefined */
    albumId?: string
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
    available(ctx: { albumId: string; seqs: number[] }): Promise<boolean>
    /**
     * 执行批量操作。
     *
     * @param ctx 相册 ID 与选中资产序号
     * @returns 无
     */
    run(ctx: { albumId: string; seqs: number[] }): Promise<void>
}

/**
 * 探测选中资产里是否存在缺页的 Pixiv 作品。
 *
 * 只读本地作品信息，不联网；命中一个即返回。
 *
 * @param albumId 相册 ID
 * @param seqs 选中资产序号
 * @returns 存在缺页时为 true
 */
async function hasMissingPages(albumId: string, seqs: number[]): Promise<boolean> {
    for (const seq of seqs.slice(0, MAX_FILL_PROBE)) {
        try {
            const work = await getAssetPixiv(albumId, seq)
            if (work !== null && hasMissingPixivPages(work)) {
                return true
            }
        } catch {
            // 本地库读取失败不影响判定，继续看下一个资产。
        }
    }
    return false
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
        count: async () => (await listPixivWorks({ limit: 1 })).total,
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
        when: ({ album, asset }: { album: AlbumSummary | null; asset: AssetSummary }) =>
            album?.pixivMode === true && extractIllustId(asset.filename) !== null,
        run: async ({ asset }: { album: AlbumSummary | null; asset: AssetSummary }) => {
            const illustId = extractIllustId(asset.filename)
            if (illustId) {
                await window.picturex.app.openExternal(illustPageUrl(illustId))
            }
        },
    },
]
const batchActions: PixivBatchAction[] = [
    {
        key: 'fill-pages',
        labelKey: 'pixiv.fill.batch',
        icon: 'pixiv',
        order: 10,
        available: ({ albumId, seqs }) => hasMissingPages(albumId, seqs),
        run: async ({ albumId, seqs }) => {
            const result = await fillPixivPages(albumId, seqs)
            notifySuccess(
                t('pixiv.fill.result', {
                    works: result.works,
                    downloaded: result.downloaded,
                    failed: result.failed,
                }),
            )
        },
    },
]
const assetGroups = [{ key: 'multi-page', group: mergePixivPages }]
const albumPanels: {
    key: string
    labelKey: string
    order: number
    component: Component
    match(album: AlbumSummary): boolean
}[] = [
    {
        key: 'pixiv',
        labelKey: 'album.settings.category.pixiv',
        order: 60,
        component: PixivSyncPanel,
        // 始终显示：相册设置里的开关负责开启 Pixiv 模式，开启后同一分区提供同步入口。
        match: () => true,
    },
]
const albumBadges = [
    {
        key: 'pixiv',
        labelKey: 'pixiv.badge',
        icon: 'pixiv',
        match: (album: AlbumSummary) => album.pixivMode,
    },
]

/** Pixiv 视图：关闭时为空。 */
export const pixivViews = computed(() => views)

/** Pixiv 设置面板：关闭时为空。 */
export const pixivSettingsPanels = computed(() => settingsPanels)

/** Pixiv 查看器面板：关闭时为空。 */
export const pixivViewerPanels = computed(() => viewerPanels)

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
export const pixivStorageSegments = computed(() => storageSegments)

/** Pixiv 存储面板：关闭时为空。 */
export const pixivStoragePanels = computed(() => storagePanels)

/** Pixiv 批量操作：关闭时为空。 */
export const pixivBatchActions = computed(() => batchActions)

/** Pixiv 相册设置分区：关闭时为空。 */
export const pixivAlbumPanels = computed(() => albumPanels)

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
