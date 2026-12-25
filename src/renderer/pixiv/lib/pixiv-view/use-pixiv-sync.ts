import { computed, ref, type ComputedRef, type Ref } from 'vue'
import type { PixivLibrarySyncResult } from '../../../contracts'
import { syncPixivLibrary } from '../../api/pixiv'
import { t } from '../../../util/i18n'
import { describeIpcError } from '../../../util/ipc-error'

/** 同步与任务组合式的参数。 */
export interface UsePixivSyncOptions {
    /** 同步结束后重读登录状态 */
    reloadStatus: () => Promise<void>
    /** 同步结束后刷新列表代次 */
    bumpData: () => void
}

/** 同步与任务状态。 */
export interface PixivSyncState {
    /** 同步进行中 */
    syncing: Ref<boolean>
    /** 同步已完成数量（按需轻量同步不暴露任务进度，恒为 0） */
    syncDone: Ref<number>
    /** 同步总数量（按需轻量同步不暴露任务进度，恒为 0） */
    syncTotal: Ref<number>
    /** 同步结果文案 */
    syncNote: Ref<string>
    /** 同步失败文案 */
    syncError: Ref<string>
    /** 同步进度百分比 */
    syncPercent: ComputedRef<number>
    /** 同步进度文案 */
    syncText: ComputedRef<string>
    /** 同步收藏资料库 */
    syncLibrary: () => Promise<void>
}

/**
 * 同步收藏资料库，并在结束后刷新列表。
 *
 * 资料库同步是按需轻量更新：不创建后台任务，也不订阅任务进度；
 * 结果直接由调用返回，失败只体现在当前操作的错误提示里，不影响已有缓存。
 *
 * @param options 同步结束后的刷新动作
 * @returns 同步状态与触发方法
 */
export function usePixivSync(options: UsePixivSyncOptions): PixivSyncState {
    /** 同步进行中。 */
    const syncing = ref(false)
    /** 同步已完成数量。 */
    const syncDone = ref(0)
    /** 同步总数量。 */
    const syncTotal = ref(0)
    /** 同步结果文案。 */
    const syncNote = ref('')
    /** 同步失败文案。 */
    const syncError = ref('')

    /** 同步进度百分比：轻量同步没有任务进度，固定 0。 */
    const syncPercent = computed<number>(() => 0)

    /** 同步进度文案。 */
    const syncText = computed<string>(() => t('pixiv.syncing'))

    /**
     * 把资料库同步结果拼成一句提示。
     *
     * @param result 引擎返回的同步统计
     * @returns 本地化文案
     */
    function syncSummary(result: PixivLibrarySyncResult): string {
        const synced = result.synced ?? 0
        const skipped = result.skipped ?? 0
        const text =
            skipped > 0
                ? t('pixiv.syncedSkipped', { count: synced, skipped })
                : t('pixiv.synced', { count: synced })
        if (result.complete === false) {
            return `${text} ${t('pixiv.syncRemaining')}`
        }
        return result.stoppedEarly === true ? `${text} ${t('pixiv.syncStoppedEarly')}` : text
    }

    /**
     * 同步收藏资料库。
     *
     * @returns 无
     */
    async function syncLibrary(): Promise<void> {
        if (syncing.value) {
            return
        }
        syncing.value = true
        syncError.value = ''
        syncNote.value = ''
        try {
            const result = await syncPixivLibrary()
            syncNote.value = syncSummary(result)
            options.bumpData()
            void options.reloadStatus()
        } catch (caught) {
            syncError.value = describeIpcError(caught, t('pixiv.syncFailed'))
        } finally {
            syncing.value = false
        }
    }

    return {
        syncing,
        syncDone,
        syncTotal,
        syncNote,
        syncError,
        syncPercent,
        syncText,
        syncLibrary,
    }
}
