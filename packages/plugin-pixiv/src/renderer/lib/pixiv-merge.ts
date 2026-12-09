import type { AssetSummary } from '@picturex/contracts'
import { extractIllustId } from './pixiv-detect'

/** 合并后的资产：多 P 作品只保留首张作为代表，其余页挂在 pageAssets。 */
export interface MergedAsset extends AssetSummary {
    /** 同一作品的全部已加载页面（含代表本身）；非多 P 时为 undefined */
    pageAssets?: AssetSummary[]
    /** 已加载页数 */
    pageCount?: number
}

/** 增量合并选项。 */
export interface MergeIncrementalOptions<T> {
    /** 取条目的唯一键 */
    keyOf: (item: T) => string
    /** 新条目插入位置；默认插到头部 */
    position?: 'head' | 'tail'
    /** 合并后保留的最大条数；省略表示不截断 */
    limit?: number
}

/**
 * 把一页新数据增量合并进已加载列表。
 *
 * 已存在的条目原位替换成最新值，不改变它在列表中的位置；只把真正新增的条目
 * 插到头部或尾部。这样底部翻页游标仍然有效，滚动位置也不会因为整表重建而丢失。
 * 同一页里重复的键只保留第一次出现。
 *
 * @param current 已加载列表
 * @param incoming 新读取的一页
 * @param options 键、插入位置与长度上限
 * @returns 合并后的新列表
 */
export function mergeIncrementalItems<T>(
    current: readonly T[],
    incoming: readonly T[],
    options: MergeIncrementalOptions<T>,
): T[] {
    const incomingByKey = new Map<string, T>()
    for (const item of incoming) {
        const key = options.keyOf(item)
        if (!incomingByKey.has(key)) {
            incomingByKey.set(key, item)
        }
    }
    const currentKeys = new Set(current.map((item) => options.keyOf(item)))
    const updated = current.map((item) => incomingByKey.get(options.keyOf(item)) ?? item)
    const addedKeys = new Set<string>()
    const added = incoming.filter((item) => {
        const key = options.keyOf(item)
        if (currentKeys.has(key) || addedKeys.has(key)) {
            return false
        }
        addedKeys.add(key)
        return true
    })
    const next = options.position === 'tail' ? [...updated, ...added] : [...added, ...updated]
    return options.limit !== undefined && next.length > options.limit
        ? next.slice(0, options.limit)
        : next
}

/**
 * 把同一 Pixiv 作品的多页合并成一张卡片。
 *
 * 只合并已加载数据；跨分页的作品可能在后续页继续追加，这里不对总数做假设。
 * 非 Pixiv 文件名的资产原样保留，并保持首次出现的顺序。
 *
 * @param items 原始资产列表
 * @returns 合并后的列表
 */
export function mergePixivPages(items: readonly AssetSummary[]): MergedAsset[] {
    const byIllust = new Map<string, MergedAsset>()
    const merged: MergedAsset[] = []
    for (const item of items) {
        const illustId = extractIllustId(item.filename)
        if (!illustId) {
            merged.push(item)
            continue
        }
        const existing = byIllust.get(illustId)
        if (existing) {
            existing.pageAssets?.push(item)
            existing.pageCount = (existing.pageCount ?? 1) + 1
            continue
        }
        const entry: MergedAsset = { ...item, pageAssets: [item], pageCount: 1 }
        byIllust.set(illustId, entry)
        merged.push(entry)
    }
    // 单页作品不挂合并字段，避免后续逻辑误判为多 P。
    for (const entry of merged) {
        if (entry.pageCount === 1) {
            delete entry.pageAssets
            delete entry.pageCount
        }
    }
    return merged
}
