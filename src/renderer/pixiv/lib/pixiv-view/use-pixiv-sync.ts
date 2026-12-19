import { computed, onBeforeUnmount, onMounted, ref, type ComputedRef, type Ref } from 'vue'
import type { EngineEvent, PixivLibrarySyncResult } from '../../../contracts'
import { waitForTask } from '../../../util/engine'
import { syncPixivLibrary } from '../../api/pixiv'
import { t } from '../../../util/i18n'
import { describeIpcError } from '../../../util/ipc-error'
import { EngineRequestError } from '../../../util/api/core'

/** 同步过程中刷新作品库的最小间隔（毫秒），避免每条进度都触发重排。 */
const SYNC_REFRESH_INTERVAL_MS = 1500

/** 同步与任务组合式的参数。 */
export interface UsePixivSyncOptions {
    /** 同步结束后重读登录状态 */
    reloadStatus: () => Promise<void>
    /** 同步结束后刷新列表代次 */
    bumpData: () => void
    /** 同步过程中按节流频率刷新作品库，让新入库作品持续出现 */
    bumpWorks: () => void
}

/** 同步与任务状态。 */
export interface PixivSyncState {
    /** 同步进行中 */
    syncing: Ref<boolean>
    /** 同步已完成数量 */
    syncDone: Ref<number>
    /** 同步总数量 */
    syncTotal: Ref<number>
    /** 同步结果文案 */
    syncNote: Ref<string>
    /** 同步失败文案 */
    syncError: Ref<string>
    /** 同步进度百分比 */
    syncPercent: ComputedRef<number>
    /** 同步进度文案 */
    syncText: ComputedRef<string>
    /** 同步收藏资料库并跟踪任务进度 */
    syncLibrary: () => Promise<void>
}

/**
 * 同步收藏资料库，并跟踪任务的当前条目与进度。
 *
 * 任务事件只认当前同步任务；同步中按节流频率刷新作品库，让新入库作品持续出现，
 * 结束时再整体刷新一次，避免作者与标签边同步边重排。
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
    /** 同步当前条目。 */
    const syncCurrent = ref('')
    /** 同步结果文案。 */
    const syncNote = ref('')
    /** 同步失败文案。 */
    const syncError = ref('')

    /** 当前同步任务 ID，用于过滤进度事件。 */
    let syncTaskId = ''
    /** 前端等待超时后仍在后台运行的任务 ID：结束后补一次数据刷新（PIX-19）。 */
    let backgroundSyncTaskId = ''
    /** 上次按节流刷新作品库的时间戳。 */
    let lastRefreshAt = 0
    /** 引擎事件订阅句柄。 */
    let unsubscribe: (() => void) | undefined

    /** 同步进度百分比。 */
    const syncPercent = computed<number>(() =>
        syncTotal.value > 0
            ? Math.min(100, Math.round((syncDone.value / syncTotal.value) * 100))
            : 0,
    )

    /** 同步进度文案：有当前条目时显示条目，没有时退回通用文案。 */
    const syncText = computed<string>(() =>
        syncCurrent.value !== ''
            ? t('pixiv.syncingCurrent', { current: syncCurrent.value })
            : t('pixiv.syncing'),
    )

    /**
     * 把资料库同步结果拼成一句提示。
     *
     * 有跳过项时把数字带上，让用户知道这次为什么快；整页都已同步而提前结束时补一句原因。
     *
     * @param result 引擎返回的同步统计；缺失时按 0 处理
     * @returns 本地化文案
     */
    function syncSummary(result: PixivLibrarySyncResult | null): string {
        const synced = result?.synced ?? 0
        const skipped = result?.skipped ?? 0
        const text =
            skipped > 0
                ? t('pixiv.syncedSkipped', { count: synced, skipped })
                : t('pixiv.synced', { count: synced })
        if (result?.complete === false) {
            // 单轮只翻一部分页：明确告诉用户还会继续增长，避免以为同步坏了。
            return `${text} ${t('pixiv.syncRemaining')}`
        }
        return result?.stoppedEarly === true ? `${text} ${t('pixiv.syncStoppedEarly')}` : text
    }

    /**
     * 处理引擎任务事件，只跟踪当前同步任务。
     *
     * @param event 引擎事件
     * @returns 无
     */
    function onEngineEvent(event: EngineEvent): void {
        // 前端等待超时后任务仍在后台：等它到达终态再补一次完整刷新（PIX-19）。
        if (
            event.type === 'task.status' &&
            event.taskId === backgroundSyncTaskId &&
            (event.status === 'completed' ||
                event.status === 'partial' ||
                event.status === 'failed' ||
                event.status === 'cancelled' ||
                event.status === 'interrupted')
        ) {
            backgroundSyncTaskId = ''
            options.bumpData()
            void options.reloadStatus()
        }
        // 只有 Pixiv 任务的事件才需要刷新本地作品库；其它任务（导入/分析等）不再每 1.5s 触发刷新（PIX-19）。
        if (
            (event.type === 'task.progress' || event.type === 'task.status') &&
            (event.taskType?.startsWith('pixiv') ?? false)
        ) {
            const now = Date.now()
            if (now - lastRefreshAt >= SYNC_REFRESH_INTERVAL_MS) {
                lastRefreshAt = now
                options.bumpWorks()
            }
        }
        if (event.type !== 'task.progress' || event.taskId !== syncTaskId) {
            return
        }
        // total 在流式同步时会增长，统一钳一遍，避免 done > total。
        syncDone.value = event.completed
        syncTotal.value = Math.max(event.total, event.completed)
        // 当前条目由引擎给出，缺失时保留上一次的值，避免文案来回跳。
        const current = event.current ?? ''
        if (current !== '') {
            syncCurrent.value = current
        }
    }

    /**
     * 同步收藏资料库，并跟踪任务的当前条目与进度。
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
        syncDone.value = 0
        syncTotal.value = 0
        syncCurrent.value = ''
        lastRefreshAt = 0
        try {
            const { taskId } = await syncPixivLibrary()
            syncTaskId = taskId
            const task = await waitForTask(taskId, { timeoutMs: 10 * 60_000 })
            syncNote.value = syncSummary(task.result as PixivLibrarySyncResult | null)
            // 结束再整体刷新一次：补上最后一次节流之后入库的作品，并让作者与标签聚合重排。
            options.bumpData()
            void options.reloadStatus()
        } catch (caught) {
            if (caught instanceof EngineRequestError && caught.code === 'TIMEOUT') {
                // 仅前端等待超时，后台任务仍在跑：不报失败，等任务终态事件再刷新（PIX-19）。
                backgroundSyncTaskId = syncTaskId
                syncNote.value = t('pixiv.syncStillRunning')
            } else {
                syncError.value = describeIpcError(caught, t('pixiv.syncFailed'))
            }
        } finally {
            syncing.value = false
            syncTaskId = ''
        }
    }

    onMounted(() => {
        unsubscribe = window.picturex.engine.onEvent(onEngineEvent)
    })

    onBeforeUnmount(() => {
        unsubscribe?.()
    })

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
