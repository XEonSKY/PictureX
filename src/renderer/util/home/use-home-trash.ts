import { ref, shallowRef, type Ref } from 'vue'
import type { AlbumSummary, AssetSummary } from '../../contracts'
import { listAssets } from '../engine'
import { t } from '../i18n'
import { describeIpcError } from '../ipc-error'

/** 创建回收站列表组合式所需的外部状态。 */
export interface UseHomeTrashOptions {
    /** 当前打开的相册 */
    activeAlbum: Ref<AlbumSummary | null>
    /** 列表级加载状态 */
    loading: Ref<boolean>
    /** 列表级错误文案 */
    error: Ref<string | null>
    /** 翻页失败的内联提示；不替换整页 */
    loadMoreError: Ref<string | null>
    /** 列表正在加载下一页 */
    loadingMore: Ref<boolean>
}

/** 首页回收站列表组合式。 */
export interface UseHomeTrash {
    /** 回收站资产 */
    trashAssets: Ref<AssetSummary[]>
    /** 回收站游标 */
    trashCursor: Ref<string | null>
    /** 回收站资产总数 */
    trashTotal: Ref<number | null>
    /** 回收站是否已加载 */
    trashLoaded: Ref<boolean>
    /** 加载回收站列表 */
    loadTrash: (album: AlbumSummary, append?: boolean) => Promise<void>
    /** 加载下一页回收站资产 */
    loadMoreTrash: () => void
    /** 离开相册时重置回收站 */
    resetForAlbum: () => void
    /** 回到相册列表时清空回收站 */
    clearForHome: () => void
}

/**
 * 管理首页回收站列表：分页、加载状态与相册切换时的清理。
 *
 * @param options 相册与共享加载状态
 * @returns 回收站状态与操作方法
 */
export function useHomeTrash(options: UseHomeTrashOptions): UseHomeTrash {
    const { activeAlbum, loading, error, loadMoreError, loadingMore } = options
    const trashAssets = shallowRef<AssetSummary[]>([])
    const trashCursor = ref<string | null>(null)
    const trashTotal = ref<number | null>(null)
    const trashLoaded = ref(false)
    /** 回收站请求代次：切相册/清空后旧结果回来必须丢弃，避免覆盖新列表（UI-05）。 */
    let trashRequestId = 0

    /**
     * 加载回收站列表。
     *
     * @param album 相册摘要
     * @param append 是否追加下一页
     * @returns 无
     */
    async function loadTrash(album: AlbumSummary, append = false): Promise<void> {
        if (!append && trashLoaded.value) {
            return
        }
        if (append) {
            if (!trashCursor.value || loadingMore.value) {
                return
            }
            loadingMore.value = true
        } else {
            loading.value = true
            error.value = null
            loadMoreError.value = null
            trashCursor.value = null
        }
        const requestId = ++trashRequestId
        try {
            const page = await listAssets(album.id, {
                ...(append && trashCursor.value ? { cursor: trashCursor.value } : {}),
                trash: true,
            })
            if (requestId !== trashRequestId) {
                return
            }
            trashAssets.value = append ? [...trashAssets.value, ...page.items] : page.items
            trashCursor.value = page.nextCursor
            trashTotal.value = page.total ?? trashTotal.value ?? page.items.length
            trashLoaded.value = true
        } catch (caught) {
            if (requestId !== trashRequestId) {
                return
            }
            if (append) {
                loadMoreError.value = describeIpcError(caught, t('common.error'))
            } else {
                error.value = describeIpcError(caught, t('common.error'))
            }
        } finally {
            if (requestId === trashRequestId) {
                loading.value = false
                loadingMore.value = false
            }
        }
    }

    /**
     * 加载下一页回收站资产。
     *
     * @returns 无
     */
    function loadMoreTrash(): void {
        if (activeAlbum.value) {
            void loadTrash(activeAlbum.value, true)
        }
    }

    /**
     * 离开相册时重置回收站。
     *
     * @returns 无
     */
    function resetForAlbum(): void {
        trashRequestId += 1
        trashAssets.value = []
        trashLoaded.value = false
        trashCursor.value = null
        trashTotal.value = null
    }

    /**
     * 回到相册列表时清空回收站。
     *
     * @returns 无
     */
    function clearForHome(): void {
        trashRequestId += 1
        trashAssets.value = []
        trashCursor.value = null
    }

    return {
        trashAssets,
        trashCursor,
        trashTotal,
        trashLoaded,
        loadTrash,
        loadMoreTrash,
        resetForAlbum,
        clearForHome,
    }
}
