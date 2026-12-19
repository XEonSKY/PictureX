/** 右键菜单条目（与宿主查看器共用 PxMenuItem 形状）。 */
export interface PixivViewerMenuItem {
    /** 菜单项键 */
    readonly key: string
    /** 本地化文案 */
    readonly label: string
}

/** 拼装右键菜单所需的上下文。 */
export interface PixivViewerMenuInput {
    /** 当前页是否已有可复制/可下载的图片 */
    readonly hasImage: boolean
    /** 是否动图：动图的当前「画面」是画布，没有可复制的静态页 */
    readonly isUgoira: boolean
    /** 是否本地模式：本地模式下没有浏览器作品页可开 */
    readonly offline: boolean
    /**
     * 取本地化文案。
     *
     * @param key 文案键
     * @returns 当前语言下的文案
     */
    readonly t: (key: string) => string
}

/**
 * 拼装查看器右键菜单。
 *
 * 没有图片时不给任何入口（避免点了必然失败）；动图不提供复制——它没有静态当前页；
 * 本地模式下作品可能根本不在上游，只保留复制与下载。
 *
 * @param input 拼装上下文
 * @returns 菜单条目
 */
export function buildViewerMenuItems(input: PixivViewerMenuInput): PixivViewerMenuItem[] {
    if (!input.hasImage) {
        return []
    }
    const items: PixivViewerMenuItem[] = []
    if (!input.isUgoira) {
        items.push({ key: 'copy', label: input.t('menu.copyImage') })
    }
    if (!input.offline) {
        items.push({ key: 'browser', label: input.t('pixiv.viewer.openInBrowser') })
    }
    items.push({ key: 'download', label: input.t('pixiv.download.title') })
    return items
}
