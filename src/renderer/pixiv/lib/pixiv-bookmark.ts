/**
 * Pixiv 收藏动作的共享实现（快捷收藏 + 批量收藏）。
 *
 * 发现页、在线网格与作品页三处面板共用同一套收藏交互：忙碌守卫、
 * 单件切换、批量执行与结果提示。面板只需提供 bookmark 函数、忙碌标记
 * 与提示出口，不再各自复制实现。
 */
import type { Ref } from 'vue'
import type { PixivBookmarksResult } from '../../contracts'
import type { PixivCardItem } from '../components/pixiv-card'
import { t } from '../../util/i18n'
import { describeIpcError } from '../../util/ipc-error'

/**
 * 创建收藏动作句柄。
 *
 * @param options.bookmark 收藏写入函数（引擎侧）
 * @param options.busy 忙碌标记
 * @param options.notice 提示出口
 * @returns 快捷收藏与批量收藏函数
 */
export function createPixivBookmarking(options: {
    bookmark: (ids: string[], bookmarked: boolean) => Promise<PixivBookmarksResult>
    busy: Ref<boolean>
    notice: (message: string) => void
}): {
    quickBookmark: (item: PixivCardItem) => Promise<void>
    bookmarkSelected: (bookmarked: boolean, ids: string[]) => Promise<void>
} {
    /**
     * 快捷收藏/取消收藏单件作品。
     *
     * @param item 作品卡片
     * @returns 无
     */
    async function quickBookmark(item: PixivCardItem): Promise<void> {
        if (options.busy.value) {
            return
        }
        const next = !item.bookmarked
        try {
            await options.bookmark([item.illustId], next)
        } catch (caught) {
            options.notice(describeIpcError(caught, t('pixiv.bulk.failed')))
        }
    }

    /**
     * 批量收藏或取消收藏。
     *
     * 收藏写入失败不回滚整批：成功的作品立即更新卡片星标，失败的只在提示条里点名。
     *
     * @param bookmarked 目标状态
     * @param ids 目标作品 ID 列表
     * @returns 无
     */
    async function bookmarkSelected(bookmarked: boolean, ids: string[]): Promise<void> {
        if (ids.length === 0 || options.busy.value) {
            return
        }
        options.busy.value = true
        try {
            const result = await options.bookmark([...ids], bookmarked)
            options.notice(
                result.failed.length === 0
                    ? t(bookmarked ? 'pixiv.bulk.bookmarkDone' : 'pixiv.bulk.unbookmarkDone', {
                          count: result.bookmarked.length,
                      })
                    : t('pixiv.bulk.bookmarkPartial', {
                          count: result.bookmarked.length,
                          failed: result.failed.length,
                      }),
            )
        } catch (caught) {
            options.notice(describeIpcError(caught, t('pixiv.bulk.failed')))
        } finally {
            options.busy.value = false
        }
    }

    return { quickBookmark, bookmarkSelected }
}
