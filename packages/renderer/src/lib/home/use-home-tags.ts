import { ref, type Ref } from 'vue'
import type { TagSummary } from '@picturex/contracts'
import { listAlbumTags } from '../engine'

/** 首页相册标签页组合式。 */
export interface UseHomeTags {
    /** 当前相册的标签 */
    albumTags: Ref<TagSummary[]>
    /** 标签列表是否正在加载 */
    albumTagsLoading: Ref<boolean>
    /** 加载相册标签列表 */
    loadAlbumTags: (albumId: string) => Promise<void>
}

/**
 * 管理相册标签页的只读标签列表。
 *
 * @returns 标签状态与加载方法
 */
export function useHomeTags(): UseHomeTags {
    const albumTags = ref<TagSummary[]>([])
    const albumTagsLoading = ref(false)

    /**
     * 加载相册的只读标签列表；失败时退回空列表。
     *
     * @param albumId 相册 ID
     * @returns 无
     */
    async function loadAlbumTags(albumId: string): Promise<void> {
        albumTagsLoading.value = true
        try {
            const list = await listAlbumTags(albumId)
            albumTags.value = list.items
        } catch {
            albumTags.value = []
        } finally {
            albumTagsLoading.value = false
        }
    }

    return { albumTags, albumTagsLoading, loadAlbumTags }
}
