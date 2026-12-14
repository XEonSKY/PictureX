import type { AssetSummary } from '@picturex/contracts'

/** 批量动作类型，取值与引擎 `batchAssets` 的 action 一致。 */
export type BatchActionKind = 'delete' | 'favorite' | 'unfavorite' | 'restore' | 'tag' | 'rename'

/** 单个相册内的批量目标。 */
export interface AlbumBatchGroup {
    /** 目标相册 id。 */
    albumId: string
    /** 该相册内被选中的资产序号。 */
    seqs: number[]
}

/**
 * 把网格上报的选中资产 ID 还原成资产摘要。
 *
 * 网格上报的是资产 ID（`@selection-change`），图库里序号按相册自增会重复，只有 ID 唯一。
 *
 * @param items 当前列表里的资产
 * @param ids 网格上报的选中资产 ID
 * @returns 选中资产，保持列表原始顺序
 */
export function resolveSelectedAssets(items: AssetSummary[], ids: string[]): AssetSummary[] {
    if (ids.length === 0) {
        return []
    }
    const wanted = new Set(ids)
    return items.filter((item) => wanted.has(item.id))
}

/**
 * 按相册把选中资产分组，保证每组只含同一相册的资产。
 *
 * 批量路由是相册级的 `POST /albums/:albumId/assets/batch`，跨相册选择必须先拆组。
 *
 * @param assets 选中资产
 * @returns 按首次出现顺序排列的相册分组
 */
export function groupAssetsByAlbum(assets: AssetSummary[]): AlbumBatchGroup[] {
    const groups = new Map<string, AlbumBatchGroup>()
    for (const asset of assets) {
        const group = groups.get(asset.albumId)
        if (!group) {
            groups.set(asset.albumId, { albumId: asset.albumId, seqs: [asset.seq] })
            continue
        }
        if (!group.seqs.includes(asset.seq)) {
            group.seqs.push(asset.seq)
        }
    }
    return [...groups.values()]
}

/**
 * 判断选中资产是否跨多个相册。
 *
 * @param assets 选中资产
 * @returns 跨相册时为 true；空选择或单相册为 false
 */
export function isCrossAlbum(assets: AssetSummary[]): boolean {
    const first = assets[0]
    if (!first) {
        return false
    }
    return assets.some((asset) => asset.albumId !== first.albumId)
}

/** 单次批量请求的序号上限，与契约 `batchAssets` 的 500 条一致。 */
export const BATCH_SEQ_LIMIT = 500

/**
 * 逐组提交批量操作并累加影响数量。
 *
 * 串行执行；每组内再按契约上限分片，避免「全选」后一次提交上千条被整体拒绝。
 * 某片失败即抛出，已提交的分片不会回滚，调用方据此提示错误并刷新列表。
 *
 * @param groups 按相册拆分的批量目标
 * @param execute 单相册提交函数，接收相册 id 与该相册的序号
 * @returns 各相册、各分片影响数量之和
 * @throws 任一相册提交失败时抛出该错误
 */
export async function runAlbumBatchGroups(
    groups: AlbumBatchGroup[],
    execute: (albumId: string, seqs: number[]) => Promise<{ affected: number }>,
): Promise<number> {
    let affected = 0
    for (const group of groups) {
        for (let index = 0; index < group.seqs.length; index += BATCH_SEQ_LIMIT) {
            const chunk = group.seqs.slice(index, index + BATCH_SEQ_LIMIT)
            if (chunk.length === 0) {
                continue
            }
            const result = await execute(group.albumId, chunk)
            affected += result.affected
        }
    }
    return affected
}
