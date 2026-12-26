import { computed, ref, type ComputedRef, type Ref } from 'vue'
import type { PixivIllustDetail, PixivWorkDetail } from '../../../contracts'
import { t } from '../../../util/i18n'
import { formatDateTime } from '../../../util/format'
import { setPixivBookmark } from '../../api/pixiv'

/** 查看器使用的作品摘要：列表项或调用方首帧种子。 */
interface PixivWorkDetailSeed {
    /** 作品标题 */
    title: string
    /** 作者昵称 */
    userName: string
    /** 原文标签 */
    tags: string[]
    /** 上游方形缩略图地址，可缺省 */
    thumbUrl?: string | null
    /** 作者 ID，可缺省 */
    userId?: string | null
    /** 作品总页数，可缺省 */
    pageCount?: number
}

/** 抽屉里的本地库命中信息。 */
interface PixivWorkLocalSource {
    /** 本机已登记的页数 */
    localPages: number
    /** 本机关联的资产数量 */
    assetCount: number
}

/** 抽屉里的本地资产定位。 */
interface PixivWorkLocalTarget {
    /** 相册 ID */
    albumId: number
    /** 资产序号 */
    seq: number
}

/** 详情字段的可选来源，用于纯函数派生。 */
export interface WorkDetailSources {
    /** 本地作品详情 */
    detail?: PixivWorkDetail | null
    /** 上游插画详情 */
    online?: PixivIllustDetail | null
    /** 列表摘要或首帧种子 */
    seed?: PixivWorkDetailSeed | null
}

/** 统计文案的翻译函数签名。 */
export type WorkDetailTranslate = (key: string, params?: Record<string, string | number>) => string

/**
 * 取作品标题：本地详情优先，其次上游详情，最后是列表摘要。
 *
 * @param sources 详情来源
 * @returns 展示标题；都缺失时为空字符串
 */
export function resolveWorkTitle(sources: WorkDetailSources): string {
    return sources.detail?.title ?? sources.online?.title ?? sources.seed?.title ?? ''
}

/**
 * 取作者昵称：本地详情优先，其次上游详情，最后是列表摘要。
 *
 * @param sources 详情来源
 * @returns 展示昵称；都缺失时为空字符串
 */
export function resolveWorkUserName(sources: WorkDetailSources): string {
    return sources.detail?.userName ?? sources.online?.userName ?? sources.seed?.userName ?? ''
}

/**
 * 取原文标签：本地详情优先，其次上游详情，最后是列表摘要。
 *
 * @param sources 详情来源
 * @returns 标签数组；都缺失时为空数组
 */
export function resolveWorkTags(sources: WorkDetailSources): string[] {
    return sources.detail?.tags ?? sources.online?.tags ?? sources.seed?.tags ?? []
}

/**
 * 取作品类型：本地详情优先，缺失时降级上游详情。
 *
 * @param sources 详情来源
 * @returns 作品类型；未知时为 null
 */
export function resolveIllustType(
    sources: WorkDetailSources,
): 'illust' | 'manga' | 'ugoira' | null {
    return sources.detail?.illustType ?? sources.online?.illustType ?? null
}

/**
 * 把作品类型翻译成界面标签。
 *
 * @param type 作品类型
 * @returns 本地化标签；未知时为 null
 */
export function resolveIllustTypeLabel(type: 'illust' | 'manga' | 'ugoira' | null): string | null {
    if (!type) {
        return null
    }
    return t(
        type === 'manga'
            ? 'pixiv.detail.typeManga'
            : type === 'ugoira'
              ? 'pixiv.detail.typeUgoira'
              : 'pixiv.detail.typeIllust',
    )
}

/**
 * 判断本地统计是否已有可用数值。
 *
 * 本地缓存可能从未抓到统计：全 0 视为缺失，继续降级上游统计。
 *
 * @param stats 统计数据
 * @returns 至少一项大于 0 时为 true
 */
function hasUsableStats(stats: PixivIllustDetail['stats'] | undefined): boolean {
    return stats !== undefined && stats.views + stats.bookmarks + stats.comments > 0
}

/**
 * 取首图像素尺寸文案：本地封面尺寸优先，缺失时降级上游详情。
 *
 * @param sources 详情来源
 * @returns 「宽 × 高」；缺任一边时为 null
 */
export function resolveDetailSize(sources: WorkDetailSources): string | null {
    const localWidth = sources.detail?.coverWidth
    const localHeight = sources.detail?.coverHeight
    if (localWidth && localHeight) {
        return `${String(localWidth)} × ${String(localHeight)}`
    }
    const width = sources.online?.width
    const height = sources.online?.height
    return width && height ? `${String(width)} × ${String(height)}` : null
}

/**
 * 取发布时间文案：本地详情优先，缺失时降级上游详情。
 *
 * @param sources 详情来源
 * @param format 时间格式化函数，默认按应用语言输出中日期
 * @returns 展示文本；没有可用时间时为 null
 */
export function resolveDetailPublished(
    sources: WorkDetailSources,
    format: (timestamp: number) => string = (timestamp) =>
        formatDateTime(timestamp, { dateStyle: 'medium' }),
): string | null {
    const created = sources.detail?.createDate || sources.online?.createDate
    if (!created) {
        return null
    }
    // 上游给的是 ISO 8601 字符串，格式化函数只接受毫秒时间戳。
    const timestamp = Date.parse(created)
    return Number.isFinite(timestamp) ? format(timestamp) : null
}

/**
 * 取当前作品所属系列：本地详情优先，缺失时降级上游详情。
 *
 * @param sources 详情来源
 * @returns 系列信息；单篇作品为 null
 */
export function resolveSeriesInfo(sources: WorkDetailSources): PixivWorkDetail['series'] {
    return sources.detail?.series ?? sources.online?.series ?? null
}

/**
 * 取系列名与序号文案。
 *
 * @param series 系列信息
 * @returns 「标题 · #序号」；没有系列时为 null
 */
export function resolveSeriesText(series: PixivWorkDetail['series']): string | null {
    return series ? `${series.title} · #${String(series.order)}` : null
}

/**
 * 取浏览、收藏与评论统计文案：本地有效统计优先，缺失时降级上游详情。
 *
 * @param sources 详情来源
 * @param translate 翻译函数
 * @returns 统计文案；本地缓存没有统计时为 null
 */
export function resolveDetailStats(
    sources: WorkDetailSources,
    translate: WorkDetailTranslate = t,
): string | null {
    const local = sources.detail?.stats
    const stats = hasUsableStats(local) ? local : (sources.online?.stats ?? local)
    if (!stats) {
        return null
    }
    // 本地缓存可能从未抓到统计：全 0 且没有在线详情时不摆一行空数字。
    if (!sources.online && !hasUsableStats(stats)) {
        return null
    }
    return translate('pixiv.detail.stats', {
        views: stats.views,
        bookmarks: stats.bookmarks,
        comments: stats.comments,
    })
}

/**
 * 取作品简介：本地非空简介优先，缺失时降级上游详情。
 *
 * @param sources 详情来源
 * @returns 简介正文；缺失时为空字符串
 */
export function resolveDetailDescription(sources: WorkDetailSources): string {
    const local = sources.detail?.description
    return local && local.trim() !== '' ? local : (sources.online?.description ?? local ?? '')
}

/**
 * 计算作者键：优先作者 ID，其次昵称兜底。
 *
 * @param sources 详情来源
 * @param userName 已派生的作者昵称
 * @returns 作者键；完全未知时为空字符串
 */
export function resolveAuthorKey(sources: WorkDetailSources, userName: string): string {
    const id = (
        sources.detail?.userId ??
        sources.online?.userId ??
        sources.seed?.userId ??
        ''
    ).trim()
    if (id !== '') {
        return id
    }
    const name = userName.trim()
    return name === '' ? '' : `name:${name}`
}

/**
 * 计算作品总页数：取各来源最大值，至少为 1。
 *
 * @param sources 详情来源
 * @param activePageCount 队列项给出的页数
 * @returns 总页数
 */
export function resolvePageCount(sources: WorkDetailSources, activePageCount: number): number {
    return Math.max(
        sources.detail?.pageCount ?? 0,
        sources.detail?.pages.length ?? 0,
        sources.online?.pageCount ?? 0,
        activePageCount,
        sources.seed?.pageCount ?? 0,
        1,
    )
}

/** 详情抽屉组合式函数的注入依赖。 */
export interface UseWorkDetailOptions {
    /** 本地作品详情 */
    detail: Ref<PixivWorkDetail | null>
    /** 上游插画详情 */
    online: Ref<PixivIllustDetail | null>
    /** 列表摘要或首帧种子 */
    seed: Ref<PixivWorkDetailSeed | null>
    /** 当前页序号（1 起） */
    pageIndex: Ref<number>
    /** 队列项给出的页数 */
    activePageCount: Ref<number>
    /** 当前作品号 */
    illustId: Ref<string>
}

/** 详情派生与收藏动作的返回值。 */
export interface UseWorkDetailResult {
    /** 作品标题 */
    title: ComputedRef<string>
    /** 作者昵称 */
    userName: ComputedRef<string>
    /** 标签列表 */
    tags: ComputedRef<string[]>
    /** 作品类型标签 */
    detailType: ComputedRef<string | null>
    /** 首图尺寸 */
    detailSize: ComputedRef<string | null>
    /** 发布时间 */
    detailPublished: ComputedRef<string | null>
    /** 系列名与序号 */
    detailSeries: ComputedRef<string | null>
    /** 所属系列 */
    detailSeriesInfo: ComputedRef<PixivWorkDetail['series']>
    /** 浏览、收藏与评论统计 */
    detailStats: ComputedRef<string | null>
    /** 作品简介 */
    detailDescription: ComputedRef<string>
    /** 作品总页数 */
    pageCount: ComputedRef<number>
    /** 作者键 */
    authorKey: ComputedRef<string>
    /** 本地库命中信息 */
    localSource: ComputedRef<PixivWorkLocalSource | null>
    /** 本地资产定位 */
    localTarget: ComputedRef<PixivWorkLocalTarget | null>
    /** 是否已收藏 */
    bookmarked: ComputedRef<boolean>
    /** 收藏状态是否已知 */
    bookmarkReady: ComputedRef<boolean>
    /** 收藏写入中 */
    bookmarkBusy: Ref<boolean>
    /** 收藏失败文案 */
    bookmarkError: Ref<string | null>
    /** 切换收藏 */
    toggleBookmark: () => Promise<void>
}

/**
 * 派生详情抽屉字段并管理收藏状态。
 *
 * 组合式函数只接收 Ref，不访问组件模板；跨组件复用时由调用方注入来源。
 *
 * @param options 详情来源与当前作品
 * @returns 详情字段、本地命中信息与收藏动作
 */
export function useWorkDetail(options: UseWorkDetailOptions): UseWorkDetailResult {
    const { detail, online, seed, pageIndex, activePageCount, illustId } = options

    /** 当前详情来源。 */
    const sources = computed<WorkDetailSources>(() => ({
        detail: detail.value,
        online: online.value,
        seed: seed.value,
    }))

    const title = computed<string>(() => resolveWorkTitle(sources.value))
    const userName = computed<string>(() => resolveWorkUserName(sources.value))
    const tags = computed<string[]>(() => resolveWorkTags(sources.value))
    const detailType = computed<string | null>(() =>
        resolveIllustTypeLabel(resolveIllustType(sources.value)),
    )
    const detailSize = computed<string | null>(() => resolveDetailSize(sources.value))
    const detailPublished = computed<string | null>(() => resolveDetailPublished(sources.value))
    const detailSeriesInfo = computed<PixivWorkDetail['series']>(() =>
        resolveSeriesInfo(sources.value),
    )
    const detailSeries = computed<string | null>(() => resolveSeriesText(detailSeriesInfo.value))
    const detailStats = computed<string | null>(() => resolveDetailStats(sources.value))
    const detailDescription = computed<string>(() => resolveDetailDescription(sources.value))
    const pageCount = computed<number>(() => resolvePageCount(sources.value, activePageCount.value))
    const authorKey = computed<string>(() => resolveAuthorKey(sources.value, userName.value))

    /** 本地库命中信息：作品在本机已下载的页数；未入库时为 null。 */
    const localSource = computed<PixivWorkLocalSource | null>(() => {
        const item = detail.value
        if (!item) {
            return null
        }
        return { localPages: item.localPages, assetCount: item.assetCount }
    })

    /** 「在本地库查看」的目标资产：当前页优先，其次作品在本机的第一件资产。 */
    const localTarget = computed<PixivWorkLocalTarget | null>(() => {
        const entry = detail.value?.pages[pageIndex.value - 1]
        if (entry?.albumId && entry.seq !== null && entry.seq !== undefined) {
            return { albumId: entry.albumId, seq: entry.seq }
        }
        const first = detail.value?.firstLocal
        return first ? { albumId: first.albumId, seq: first.seq } : null
    })

    /** 收藏写入中。 */
    const bookmarkBusy = ref(false)
    /** 收藏失败文案。 */
    const bookmarkError = ref<string | null>(null)
    /** 是否已收藏。 */
    const bookmarked = computed<boolean>(() => online.value?.bookmarked === true)
    /** 收藏状态是否已知：未登录或上游失败时按钮置灰。 */
    const bookmarkReady = computed<boolean>(() => online.value !== null)

    /**
     * 切换收藏；成功后只更新在线详情里的收藏状态。
     *
     * @returns 无
     */
    async function toggleBookmark(): Promise<void> {
        if (bookmarkBusy.value || !bookmarkReady.value) {
            return
        }
        bookmarkBusy.value = true
        bookmarkError.value = null
        try {
            const result = await setPixivBookmark(illustId.value, !bookmarked.value)
            if (online.value) {
                online.value = { ...online.value, bookmarked: result.bookmarked }
            }
        } catch (caught) {
            bookmarkError.value =
                caught instanceof Error && caught.message
                    ? caught.message
                    : t('pixiv.viewer.bookmarkFailed')
        } finally {
            bookmarkBusy.value = false
        }
    }

    return {
        title,
        userName,
        tags,
        detailType,
        detailSize,
        detailPublished,
        detailSeries,
        detailSeriesInfo,
        detailStats,
        detailDescription,
        pageCount,
        authorKey,
        localSource,
        localTarget,
        bookmarked,
        bookmarkReady,
        bookmarkBusy,
        bookmarkError,
        toggleBookmark,
    }
}
