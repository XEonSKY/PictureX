import type { PixivOnlineWork, PixivWorkSummary } from '@picturex/contracts'

/**
 * 作品卡片的展示模型。
 *
 * 本地作品（`PixivWorkSummary`）与在线作品（`PixivOnlineWork`）字段不同，
 * 卡片只消费这一层：两种来源的差异在建模型时抹平，卡片组件不必分叉。
 */
export interface PixivCardItem {
    /** 作品号 */
    illustId: string
    /** 标题 */
    title: string
    /** 作者昵称 */
    userName: string
    /** 作品总页数 */
    pageCount: number
    /** 原文标签 */
    tags: string[]
    /** 是否为动图作品 */
    isUgoira: boolean
    /** 上游是否已删除该作品 */
    missing: boolean
    /** 本机已下载页数；在线作品为 0 */
    localPages: number
    /** 是否为已收藏作品；本地列表不使用 */
    bookmarked: boolean
    /** 本地封面（pxasset 签名地址），本机有资产时优先使用 */
    coverUrl: string | null
    /** 本地封面所在的相册；没有本地资产时为 null */
    localAlbumId: string | null
    /** 本地封面对应的资产序号；没有本地资产时为 null */
    localSeq: number | null
    /** 上游缩略图原始地址，必须经代理后展示 */
    remoteUrl: string | null
    /** 分级：0 全年龄，1 R-18，2 R-18G */
    xRestrict: number
    /** 封面真实宽高比（宽 / 高）；未知时为 null，由瀑布流回落到 3:4 */
    coverAspect: number | null
}

/**
 * 把宽高换算成可用的封面比例。
 *
 * 只接受两个正数，并夹在 0.4–2.5 之间：极端长图会把瀑布流列拉成一条细线，
 * 夹住之后既保留原图的横竖观感，又不会破坏版面。
 *
 * @param width 像素宽度
 * @param height 像素高度
 * @returns 宽高比；缺失或非法时为 null
 */
function toAspect(
    width: number | null | undefined,
    height: number | null | undefined,
): number | null {
    if (typeof width !== 'number' || typeof height !== 'number') {
        return null
    }
    if (!(width > 0) || !(height > 0)) {
        return null
    }
    return Math.min(2.5, Math.max(0.4, width / height))
}

/**
 * 把旧的方形缩略图地址升级为同源的 540 档地址。
 *
 * 早期同步把 `square_medium`（360px 方形裁切）写进本地缓存；新版改用 `medium`
 * 保留原始比例，但旧记录不会被默认同步刷新。这里按 Pixiv CDN 的固定路径规则
 * 就地改写，避免旧库一直显示糊图；不是方形地址时原样返回。
 *
 * @param url 上游缩略图地址
 * @returns 升级后的地址；不需要升级或输入为空时原样返回
 */
export function upgradePixivThumbUrl(url: string | null): string | null {
    if (!url || !url.includes('_square1200')) {
        return url
    }
    return url
        .replace(/\/c\/\d+x\d+(?:_\d+)?\//, '/c/540x540_70/')
        .replace('_square1200.', '_master1200.')
}

/**
 * 从 Pixiv 缩略图地址推导同页原图地址。
 *
 * 上游详情接口偶发限流或超时，但列表已经给了缩略图地址。Pixiv CDN 的缩略图与
 * 原图路径只差 `/c/<尺寸>_<质量>/img-master/` 与 `/img-original/`，文件名去掉
 * `_master1200` / `_square1200` 后缀。推导只在路径严格匹配时生效，避免误改镜像地址。
 *
 * @param url 上游缩略图地址
 * @returns 原图地址；无法可靠推导时为 null
 */
export function originalFromPixivThumbUrl(url: string | null): string | null {
    if (!url) {
        return null
    }
    let parsed: URL
    try {
        parsed = new URL(url)
    } catch {
        return null
    }
    if (!/(^|\.)pximg\.net$/i.test(parsed.hostname)) {
        return null
    }
    const match = /^\/c\/[^/]+\/img-master\/(.+)$/.exec(parsed.pathname)
    if (!match?.[1]) {
        return null
    }
    const file = match[1].replace(/_p(\d+)_(?:square|master)1200(\.[A-Za-z0-9]+)?$/, '_p$1$2')
    if (!/_p\d+(\.[A-Za-z0-9]+)?$/.test(file)) {
        return null
    }
    return `${parsed.origin}/img-original/${file}`
}

/**
 * 把本地作品摘要转成卡片模型。
 *
 * @param work 本地作品摘要
 * @returns 卡片模型
 */
export function cardFromWork(work: PixivWorkSummary): PixivCardItem {
    return {
        illustId: work.illustId,
        title: work.title,
        userName: work.userName,
        pageCount: work.pageCount,
        tags: work.tags,
        isUgoira: work.isUgoira,
        missing: work.status === 'missing',
        localPages: work.localPages,
        bookmarked: false,
        coverUrl: work.coverThumbUrl,
        localAlbumId: work.firstLocal?.albumId ?? null,
        localSeq: work.firstLocal?.seq ?? null,
        remoteUrl: upgradePixivThumbUrl(work.remoteThumbUrl),
        xRestrict: work.xRestrict,
        coverAspect: toAspect(work.coverWidth, work.coverHeight),
    }
}

/**
 * 把在线作品转成卡片模型。
 *
 * 在线作品没有本地资产，封面一律走上游缩略图（经代理）。
 *
 * @param work 在线作品
 * @returns 卡片模型
 */
export function cardFromOnline(work: PixivOnlineWork): PixivCardItem {
    return {
        illustId: work.illustId,
        title: work.title,
        userName: work.userName,
        pageCount: work.pageCount,
        tags: work.tags,
        isUgoira: work.isUgoira,
        missing: false,
        localPages: 0,
        bookmarked: work.bookmarked,
        coverUrl: null,
        localAlbumId: null,
        localSeq: null,
        remoteUrl: upgradePixivThumbUrl(work.thumbUrl),
        xRestrict: work.xRestrict,
        coverAspect: toAspect(work.width, work.height),
    }
}
