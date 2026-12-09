import { ref, type Ref } from 'vue'
import type { AlbumSummary } from '@picturex/contracts'

/** 创建首页导入导出组合式所需的外部状态。 */
export interface UseHomeDropOptions {
    /** 重新加载首页相册列表 */
    loadAlbums: (quiet?: boolean) => Promise<void>
    /** 导入任务已创建，通知页面切走 */
    onImportStarted: () => void
}

/** 首页拖放导入与导出弹窗组合式。 */
export interface UseHomeDrop {
    /** 导出对话框是否可见 */
    exportOpen: Ref<boolean>
    /** 导入任务创建后通知页面刷新 */
    onImportStarted: () => void
    /** 处理拖拽到相册卡片后已提交的导入任务 */
    onAlbumDropImported: (payload: { album: AlbumSummary; count: number }) => void
}

/**
 * 管理首页的导入、导出与拖放导入结果刷新。
 *
 * @param options 相册刷新方法与导入任务回调
 * @returns 导入导出状态与操作方法
 */
export function useHomeDrop(options: UseHomeDropOptions): UseHomeDrop {
    const { loadAlbums, onImportStarted: notifyImportStarted } = options
    const exportOpen = ref(false)

    /**
     * 处理导入任务创建：通知页面刷新。
     *
     * @returns 无
     */
    function onImportStarted(): void {
        notifyImportStarted()
    }

    /**
     * 处理拖拽到相册卡片后已提交的导入任务。
     *
     * 导入由任务中心自行推进，完成事件已经统一刷新列表；这里只静默刷新相册摘要，
     * 不切到任务页，拖拽是就地操作，打断当前浏览反而突兀。
     *
     * @param payload 目标相册与本次提交的路径条数
     * @returns 无
     */
    function onAlbumDropImported(payload: { album: AlbumSummary; count: number }): void {
        if (payload.count <= 0) {
            return
        }
        void loadAlbums(true)
    }

    return {
        exportOpen,
        onImportStarted,
        onAlbumDropImported,
    }
}
