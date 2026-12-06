import type { AlbumSummary, AssetSummary, Settings, StorageInfo } from '@picturex/contracts'
import type { RendererPluginContribution } from '@picturex/plugin-api'
import { PxPixivLogo } from '@picturex/ui'
import { t } from '@picturex/renderer/lib/i18n'
import { notifySuccess } from '@picturex/renderer/lib/notify'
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

/**
 * 判断当前设置下是否启用 Pixiv。
 *
 * @param settings 设置快照
 * @returns 启用时为 true
 */
function enabled(settings: Settings): boolean {
    return settings.pixivEnabled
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

/**
 * Pixiv 渲染层插件贡献。
 *
 * 宿主只认识视图、设置面板、查看器面板等通用扩展点；
 * 关闭开关时整包不加载，所有入口与统计随之消失。
 */
export const pixivRendererPlugin: RendererPluginContribution = {
    id: 'pixiv',
    views: [
        {
            key: 'pixiv',
            labelKey: 'nav.pixiv',
            icon: 'pixiv',
            iconComponent: PxPixivLogo,
            order: 10,
            component: PixivView,
        },
    ],
    settingsPanels: [
        {
            key: 'pixiv',
            labelKey: 'settings.category.pixiv',
            category: 'pixiv',
            group: 'extensions',
            order: 20,
            component: SettingsPixivPanel,
            enabled,
        },
    ],
    viewerPanels: [
        {
            key: 'pixiv',
            labelKey: 'pixiv.panel.title',
            order: 10,
            component: ViewerPixivPanel,
            match: (ctx) => ctx.kind !== 'video' && extractIllustId(ctx.filename) !== null,
        },
    ],
    dashboardStats: [
        {
            key: 'pixiv',
            labelKey: 'dashboard.stat.pixiv',
            icon: 'pixiv',
            view: 'pixiv',
            order: 10,
            enabled,
            count: async () => (await listPixivWorks({ limit: 1 })).total,
        },
    ],
    dashboardShortcuts: [
        {
            key: 'pixiv',
            labelKey: 'dashboard.shortcut.pixiv',
            hintKey: 'dashboard.shortcut.pixivHint',
            icon: 'pixiv',
            view: 'pixiv',
            order: 10,
            enabled,
        },
    ],
    storageSegments: [
        {
            key: 'pixiv',
            labelKey: 'dashboard.storage.pixiv',
            bytes: (info: StorageInfo) => info.pixivBytes,
        },
    ],
    storagePanels: [{ key: 'pixiv', component: PixivCachePanel }],
    assetMenuItems: [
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
    ],
    batchActions: [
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
    ],
    assetGroups: [{ key: 'multi-page', group: mergePixivPages }],
    albumPanels: [
        {
            key: 'pixiv',
            labelKey: 'album.settings.category.pixiv',
            order: 60,
            component: PixivSyncPanel,
            // 始终显示：相册设置里的开关负责开启 Pixiv 模式，开启后同一分区提供同步入口。
            match: () => true,
        },
    ],
    assetBadges: [],
    albumBadges: [
        {
            key: 'pixiv',
            labelKey: 'pixiv.badge',
            icon: 'pixiv',
            match: (album) => album.pixivMode,
        },
    ],
    messages: pixivMessages,
}
