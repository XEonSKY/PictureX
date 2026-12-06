import type { AssetPage, AssetSummary } from '@picturex/contracts'

/**
 * 图库筛选条件。
 *
 * 页面把快照原样传给 {@link normalizeLibraryFilter}，它负责去掉空值，
 * 保证「同一组筛选」总能得到同一个 key，不会因为空字符串或多余空格产生第二份请求。
 */
export interface LibraryFilter {
    /** 关键词；空串与纯空白都视为不过滤 */
    search: string
    /** 只看收藏 */
    favorite: boolean
    /** 标签 ID 列表；空数组视为不筛选，多选语义为同时命中（AND） */
    tagIds: string[]
}

/**
 * 归一化图库筛选条件。
 *
 * 关键词去首尾空白并截到契约上限（200 字符），标签 ID 同样去空白；
 * 返回值可直接用于请求参数，也可用于生成请求 key。
 *
 * @param filter 页面当前的筛选条件
 * @returns 归一化后的筛选条件
 */
export function normalizeLibraryFilter(filter: LibraryFilter): LibraryFilter {
    return {
        search: normalizeLibrarySearch(filter.search),
        favorite: filter.favorite === true,
        tagIds: [...new Set(filter.tagIds.map((id) => id.trim()).filter((id) => id !== ''))].sort(),
    }
}

/**
 * 归一化关键词。
 *
 * @param search 原始关键词
 * @returns 去空白并截断到 200 字符的关键词，无有效内容时为空字符串
 */
export function normalizeLibrarySearch(search: string): string {
    return search.trim().slice(0, 200)
}

/**
 * 把归一化筛选条件拼成请求 key。
 *
 * 关键词里的 `|` 会被转义，避免 `a|b` 与 `a` + `b` 拼出同一个 key。
 *
 * @param filter 已归一化的筛选条件
 * @returns 可用于比较的稳定字符串
 */
export function libraryFilterKey(filter: LibraryFilter): string {
    const search = filter.search.replace(/\\/g, '\\\\').replace(/\|/g, '\\|')
    return `${search}|f:${filter.favorite ? 1 : 0}|t:${filter.tagIds.join(',')}`
}

/**
 * 按资产 ID 合并两页结果。
 *
 * 全局图库按「拍摄时间 + 序号」排序，排序值可能相同；翻页期间若有新资产入库，
 * 两张相邻页会出现重叠行。这里只保留首次出现的那个，避免同一张图渲染两次。
 *
 * @param head 已有列表
 * @param tail 新到的一页
 * @returns 去重后的新数组；无重复时直接返回拼接结果
 */
export function mergeAssetPage(head: AssetSummary[], tail: AssetSummary[]): AssetSummary[] {
    if (tail.length === 0) {
        return head
    }
    const seen = new Set<string>()
    for (const item of head) {
        seen.add(item.id)
    }
    const fresh: AssetSummary[] = []
    for (const item of tail) {
        if (seen.has(item.id)) {
            continue
        }
        seen.add(item.id)
        fresh.push(item)
    }
    return fresh.length === tail.length ? [...head, ...tail] : [...head, ...fresh]
}

/**
 * 合并第一页结果。
 *
 * 刷新期间旧列表仍留在屏幕上供用户继续浏览，新到的一页若与旧列表重叠，
 * 就地复用旧对象（已在 DOM 里、自带已加载的缩略图），只把新出现的资产放到前面。
 *
 * @param previous 刷新前的列表
 * @param page 新到的第一页
 * @returns 用于替换列表的新数组
 */
export function replaceAssetPage(previous: AssetSummary[], page: AssetSummary[]): AssetSummary[] {
    if (previous.length === 0) {
        return page
    }
    const byId = new Map<string, AssetSummary>()
    for (const item of previous) {
        byId.set(item.id, item)
    }
    return page.map((item) => byId.get(item.id) ?? item)
}

/**
 * 修正分页计数。
 *
 * 引擎返回的 total 可能落后于新增资产；虚拟滚动条必须覆盖已加载行，否则滚不到最后一屏。
 * 续页不带 total 时沿用当前值，不因缺少字段把滚动条缩回一小段。
 *
 * @param page 新到的一页
 * @param loaded 合并后的已加载数量
 * @param current 当前页面持有的 total
 * @returns 修正后的 total
 */
export function reconcileTotal(page: AssetPage, loaded: number, current: number | null): number {
    return Math.max(page.total ?? current ?? loaded, loaded)
}

/**
 * 判断两次加载是否属于同一条件、同一续页。
 *
 * 条件变化或游标被重置后，仍在路上的旧请求一律丢弃。
 *
 * @param expected 发起请求时记录的 key
 * @param expectedCursor 发起请求时使用的游标；刷新页为 null
 * @param current 当前 key
 * @param currentCursor 当前游标
 * @returns 是否仍然有效
 */
export function isSameLoad(
    expected: string,
    expectedCursor: string | null,
    current: string,
    currentCursor: string | null,
): boolean {
    return expected === current && expectedCursor === currentCursor
}
