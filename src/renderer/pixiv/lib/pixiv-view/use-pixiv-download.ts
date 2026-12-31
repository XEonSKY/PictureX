import { ref, type Ref } from 'vue'
import type { PixivDownloadTarget, Settings } from '../../../contracts'
import { downloadPixivWorks } from '../../api/pixiv'
import { getSettings } from '../../../util/api/settings'
import { t } from '../../../util/i18n'
import { describeIpcError } from '../../../util/ipc-error'

/** 单次下载路由允许的最大作品数。 */
const MAX_WORKS_PER_REQUEST = 200

/** 下载控制器参数。 */
export interface UsePixivDownloadOptions {
    /** 当前是否已登录 Pixiv */
    readonly configured: () => boolean
    /** 一次性提示文案写回宿主 */
    readonly setNotice: (text: string) => void
}

/** 下载控制器。 */
export interface PixivDownloadController {
    /** 正在解析下载位置或提交任务 */
    readonly busy: Ref<boolean>
    /**
     * 下载指定作品。
     *
     * 按设置决定保存位置：`ask` 弹文件选择器选文件夹，`folder` 用默认文件夹，
     * `album` 写入默认相册；任务交给任务中心，本方法只负责创建任务。
     *
     * @param illustIds 作品 ID 列表
     * @returns 无
     */
    readonly downloadIllusts: (illustIds: readonly string[]) => Promise<void>
}

/**
 * 解析本次下载目标；未配置或用户取消时提示并返回 null。
 *
 * @param settings 当前设置
 * @param setNotice 提示写回
 * @returns 下载目标；取消或不可用时为 null
 */
async function resolveDownloadTarget(
    settings: Settings,
    setNotice: (text: string) => void,
): Promise<PixivDownloadTarget | null> {
    const mode = settings.pixivDownloadTargetMode
    if (mode === 'album') {
        if (settings.pixivDownloadAlbumId === null) {
            setNotice(t('pixiv.download.noAlbum'))
            return null
        }
        return { kind: 'album', albumId: settings.pixivDownloadAlbumId }
    }
    if (mode === 'folder') {
        const dir = settings.pixivDownloadDir.trim()
        if (dir === '') {
            setNotice(t('pixiv.download.noDir'))
            return null
        }
        return { kind: 'folder', dir }
    }
    const directory = await window.picturex.app.pickDirectory()
    if (!directory) {
        return null
    }
    return { kind: 'folder', dir: directory }
}

/**
 * Pixiv 页面下载控制：读取设置里的默认位置并提交下载任务。
 *
 * @param options 登录态与提示回调
 * @returns 下载状态与方法
 */
export function usePixivDownload(options: UsePixivDownloadOptions): PixivDownloadController {
    const busy = ref(false)

    async function downloadIllusts(illustIds: readonly string[]): Promise<void> {
        if (busy.value) {
            return
        }
        const ids = [...new Set(illustIds.map((id) => id.trim()).filter((id) => id !== ''))]
        if (ids.length === 0) {
            return
        }
        if (!options.configured()) {
            options.setNotice(t('pixiv.download.needLogin'))
            return
        }
        busy.value = true
        try {
            const settings = await getSettings()
            const target = await resolveDownloadTarget(settings, options.setNotice)
            if (!target) {
                return
            }
            for (let start = 0; start < ids.length; start += MAX_WORKS_PER_REQUEST) {
                const chunk = ids.slice(start, start + MAX_WORKS_PER_REQUEST)
                await downloadPixivWorks({
                    illustIds: chunk,
                    target,
                    ugoiraToGif: settings.pixivUgoiraToGif,
                    bookmarkAfter: settings.pixivAutoBookmarkAfterDownload,
                })
            }
            options.setNotice(t('pixiv.download.queued'))
        } catch (caught) {
            options.setNotice(describeIpcError(caught, t('pixiv.download.failed')))
        } finally {
            busy.value = false
        }
    }

    return { busy, downloadIllusts }
}
