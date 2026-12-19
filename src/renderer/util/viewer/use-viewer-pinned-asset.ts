/**
 * 查看器列表窗口之外的展示覆盖项：相似结果或分P 跳转命中尚未加载的资产时，
 * 单独取一份摘要作为展示覆盖项，直到列表位置发生变化。
 */
import { computed, ref, watch } from 'vue'
import { buildPath, getAssetThumbnailRoute, type AssetSummary } from '../../contracts'
import { getAssetInfo } from '../api/assets'
import { createRequest, requestData } from '../api/core'

/** 分P 跳转取预览图时使用的缩略图档位：够看清整页，又不必取回原图。 */
const PINNED_THUMB_SIZE = 1024

/** 覆盖项依赖。 */
export interface ViewerPinnedOptions {
    /** 宿主传入的资产列表。 */
    readonly items: () => AssetSummary[]
    /** 当前列表下标。 */
    readonly index: () => number
    /** 宿主列表上的当前资产（不含覆盖项）。 */
    readonly baseCurrent: () => AssetSummary | null
    /** 切换到宿主列表下标。 */
    readonly navigateTo: (index: number) => void
    /** 收起详情/标签/相似抽屉。 */
    readonly closePanels: () => void
}

/** 创建展示覆盖项组合式。 */
export function useViewerPinnedAsset(options: ViewerPinnedOptions) {
    /** 不在宿主列表窗口内的展示覆盖项。 */
    const pinnedAsset = ref<AssetSummary | null>(null)
    /** 当前展示资产：覆盖项优先，否则取宿主列表位置。 */
    const current = computed<AssetSummary | null>(() => pinnedAsset.value ?? options.baseCurrent())
    /** 分P 跳转的摘要请求令牌：连续点击时只采纳最后一次结果。 */
    let pinnedToken = 0

    /** 放弃覆盖项，并作废在途摘要请求。 */
    function resetPinned(): void {
        pinnedToken += 1
        pinnedAsset.value = null
    }

    /**
     * 读取某个资产序号的摘要，供不在宿主列表窗口里的资产使用。
     *
     * @param albumId 相册 ID
     * @param seq 资产序号
     * @returns 可用于查看器展示的资产摘要
     */
    async function fetchPinnedSummary(albumId: string, seq: number): Promise<AssetSummary> {
        const info = await getAssetInfo(albumId, seq)
        const thumb = await requestData<{ data: string | null }>(
            createRequest(
                'GET',
                buildPath(getAssetThumbnailRoute, {
                    albumId,
                    seq,
                    size: PINNED_THUMB_SIZE,
                }),
            ),
        )
        const thumbUrl = thumb.data === null ? null : 'data:image/jpeg;base64,' + thumb.data
        return {
            id: info.id,
            albumId: info.albumId,
            seq: info.seq,
            filename: info.filename,
            kind: info.kind,
            width: info.width,
            height: info.height,
            size: info.size,
            takenAt: info.takenAt,
            addedAt: info.addedAt,
            favorite: false,
            thumbUrl,
            thumbUrls: thumbUrl === null ? null : { [PINNED_THUMB_SIZE]: thumbUrl },
            previewUrl: info.previewUrl ?? null,
            originalUrl: info.originalUrl ?? null,
        }
    }

    /** 切换到相似结果里的某张图片；命中宿主列表时走翻页，否则记为展示覆盖项。 */
    function switchToAsset(asset: AssetSummary): void {
        // 任何一次点选都要作废在途的摘要请求，避免旧结果随后覆盖当前资产。
        pinnedToken += 1
        const index = options.items().findIndex((item) => item.id === asset.id)
        if (index >= 0) {
            pinnedAsset.value = null
            options.navigateTo(index)
            return
        }
        pinnedAsset.value = asset
    }

    /** 跳到当前作品的某一页资产。 */
    async function openPageAsset(seq: number): Promise<void> {
        const albumId = current.value?.albumId ?? ''
        if (albumId === '') {
            return
        }
        // 同一序号在不同相册里可能指向别的资产，必须按相册一起匹配。
        const index = options
            .items()
            .findIndex((item) => item.albumId === albumId && item.seq === seq)
        const token = (pinnedToken += 1)
        if (index >= 0) {
            pinnedAsset.value = null
            options.navigateTo(index)
            return
        }
        try {
            const summary = await fetchPinnedSummary(albumId, seq)
            if (token !== pinnedToken) {
                return
            }
            pinnedAsset.value = summary
        } catch {
            // 取不到摘要时保持当前资产，不跳到空白页。
        }
    }

    // 宿主切换列表位置时放弃相似结果的覆盖项，视图回到列表上的当前资产。
    watch(
        () => options.index(),
        () => {
            // 列表位置变化后旧摘要请求失效，防止它把视图拉回覆盖项。
            pinnedToken += 1
            pinnedAsset.value = null
            // 宿主换的是另一张图：详情抽屉收起，下次打开按新资产重新决定默认页。
            options.closePanels()
        },
    )

    return { pinnedAsset, current, switchToAsset, openPageAsset, resetPinned }
}
