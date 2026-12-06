import type { AssetSummary } from '@picturex/contracts'
import { extractIllustId } from './pixiv-detect'

/** 合并后的资产：多 P 作品只保留首张作为代表，其余页挂在 pageAssets。 */
export interface MergedAsset extends AssetSummary {
    /** 同一作品的全部已加载页面（含代表本身）；非多 P 时为 undefined */
    pageAssets?: AssetSummary[]
    /** 已加载页数 */
    pageCount?: number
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
