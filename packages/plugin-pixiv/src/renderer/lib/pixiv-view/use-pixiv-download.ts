import { ref, type Ref } from 'vue'
import type { PixivDownloadResult } from '@picturex/contracts'
import { downloadPixivWorks } from '../../api/pixiv'
import { getSettings } from '@picturex/renderer/lib/engine'
import { t } from '@picturex/renderer/lib/i18n'

/** 下载组合式的参数。 */
export interface UsePixivDownloadOptions {
    /** 下载结束后刷新列表代次 */
    bumpData: () => void
}

/** 下载状态。 */
export interface PixivDownloadState {
    /** 下载弹窗是否打开 */
    downloadOpen: Ref<boolean>
    /** 待下载作品号 */
    downloadIds: Ref<string[]>
    /** 直接下载（不弹窗）进行中 */
    downloading: Ref<boolean>
    /** 下载结果文案 */
    downloadNote: Ref<string>
    /** 发起下载：按设置直接下载或弹出目标选择 */
    requestDownload: (illustIds: string[]) => Promise<void>
    /** 下载弹窗完成回调 */
    onDownloadDone: (result: PixivDownloadResult) => void
}

/**
 * 管理 Pixiv 下载的目标选择、进度与结果提示。
 *
 * 设置里选了「每次都问」或没有默认位置时弹窗，否则直接按默认位置下载。
 *
 * @param options 下载结束后的刷新动作
 * @returns 下载状态与触发方法
 */
export function usePixivDownload(options: UsePixivDownloadOptions): PixivDownloadState {
    /** 下载弹窗是否打开。 */
    const downloadOpen = ref(false)
    /** 待下载作品号。 */
    const downloadIds = ref<string[]>([])
    /** 直接下载（不弹窗）进行中。 */
    const downloading = ref(false)
    /** 下载结果文案。 */
    const downloadNote = ref('')

    /**
     * 把下载结果拼成一句提示。
     *
     * @param result 下载统计
     * @returns 本地化文案
     */
    function downloadSummary(result: PixivDownloadResult): string {
        if (result.partial && result.missingPages > 0 && result.failed === 0) {
            return t('pixiv.download.missingPages', {
                works: result.works,
                pages: result.pages,
                missing: result.missingPages,
            })
        }
        if (result.failed > 0) {
            return t('pixiv.download.partial', {
                works: result.works,
                pages: result.pages,
                failed: result.failed,
            })
        }
        return t('pixiv.download.done', { works: result.works, pages: result.pages })
    }

    /**
     * 按给定目标直接下载。
     *
     * @param illustIds 作品号
     * @param target 下载目标
     * @param ugoiraToGif 动图是否转 GIF
     * @param bookmarkAfter 下载后是否收藏
     * @returns 无
     */
    async function runDownload(
        illustIds: string[],
        target: { kind: 'album'; albumId: string } | { kind: 'folder'; dir: string },
        ugoiraToGif: boolean,
        bookmarkAfter: boolean,
    ): Promise<void> {
        downloading.value = true
        downloadNote.value = t('pixiv.download.running')
        try {
            const result = await downloadPixivWorks({
                illustIds,
                target,
                ugoiraToGif,
                bookmarkAfter,
            })
            downloadNote.value = downloadSummary(result)
            options.bumpData()
        } catch (caught) {
            downloadNote.value =
                caught instanceof Error && caught.message
                    ? caught.message
                    : t('pixiv.download.failed')
        } finally {
            downloading.value = false
        }
    }

    /**
     * 发起下载：设置里选了「每次都问」就弹窗，否则直接按默认位置下载。
     *
     * @param illustIds 作品号
     * @returns 无
     */
    async function requestDownload(illustIds: string[]): Promise<void> {
        if (illustIds.length === 0 || downloading.value) {
            return
        }
        downloadIds.value = illustIds
        try {
            const settings = await getSettings()
            const target = settings.pixivDownloadAlbumId
                ? { kind: 'album' as const, albumId: settings.pixivDownloadAlbumId }
                : settings.pixivDownloadDir
                  ? { kind: 'folder' as const, dir: settings.pixivDownloadDir }
                  : null
            if (!settings.pixivDownloadAskEachTime && target) {
                await runDownload(
                    illustIds,
                    target,
                    settings.pixivUgoiraToGif,
                    settings.pixivAutoBookmarkAfterDownload,
                )
                return
            }
        } catch {
            // 读不到设置就退回弹窗，让用户当场选目标。
        }
        downloadOpen.value = true
    }

    /**
     * 下载弹窗完成回调。
     *
     * @param result 下载统计
     * @returns 无
     */
    function onDownloadDone(result: PixivDownloadResult): void {
        downloadNote.value = downloadSummary(result)
        options.bumpData()
    }

    return { downloadOpen, downloadIds, downloading, downloadNote, requestDownload, onDownloadDone }
}
