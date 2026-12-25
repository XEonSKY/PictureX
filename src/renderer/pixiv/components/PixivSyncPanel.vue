<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import type { AlbumSummary, TaskStatus } from '../../contracts'
import { PxButton } from '../../design-system'
import { getTask, waitForTask } from '../../util/engine'
import { syncPixiv } from '../api/pixiv'
import { t } from '../../util/i18n'
import SettingsSection from '../../components/settings/SettingsSection.vue'
import { describeIpcError } from '../../util/ipc-error'

/** 组件属性。 */
const props = defineProps<{
    /** 目标相册 */
    album: AlbumSummary
}>()

/** 同步任务的展示状态。 */
interface SyncTaskView {
    /** 任务状态 */
    readonly status: TaskStatus
    /** 已完成资产数 */
    readonly done: number
    /** 待同步资产总数；0 表示尚未拿到总数 */
    readonly total: number
    /** 失败错误码 */
    readonly errorCode: string | null
    /** 当前正在处理的作品号或文件名；没有时为空串 */
    readonly current: string
}

const syncing = ref(false)
const message = ref<string | null>(null)
const error = ref<string | null>(null)
const task = ref<SyncTaskView | null>(null)
/** 当前正在跟踪的任务 ID；事件订阅据此过滤无关任务。 */
const activeTaskId = ref<string | null>(null)
let unsubscribe: (() => void) | null = null
/** 待合并的高频进度/状态事件；按显示帧合并，避免每条事件都触发重渲染。 */
let pendingEvent: TaskEventLike | null = null
let eventScheduled = false

/** 同步面板关心的引擎事件子集。 */
type TaskEventLike = {
    readonly type: 'task.progress' | 'task.status'
    readonly taskId: string
    readonly status?: TaskStatus
    readonly completed?: number
    readonly total?: number
    readonly current?: string | null
}

/** 任务是否仍在运行（排队、运行、暂停都算）。 */
const taskActive = computed(() => {
    const status = task.value?.status
    return status === 'pending' || status === 'running' || status === 'paused'
})

/**
 * 进度文案。
 *
 * 总数未知时用省略号占位，绝不显示成「已处理 / —」，避免用户误以为任务卡死。
 *
 * @returns 形如 `3 / 12` 或 `3 / …` 的进度文本
 */
const progressLabel = computed(() => {
    const done = task.value?.done ?? 0
    const total = task.value?.total ?? 0
    return total > 0 ? `${String(done)} / ${String(total)}` : `${String(done)} / …`
})

/**
 * 任务状态文案。
 *
 * @returns 本地化的状态词
 */
const statusLabel = computed(() => {
    const status = task.value?.status
    return status ? t(`tasks.status.${status}`) : ''
})

/** 失败文案：状态词 + 错误码；错误码与语言无关，便于用户反馈问题。 */
const failureLabel = computed(() => {
    const view = task.value
    if (!view) {
        return error.value ?? ''
    }
    if (view.status === 'completed') {
        return error.value ?? ''
    }
    if (view.status === 'pending' || view.status === 'running' || view.status === 'paused') {
        return error.value ?? ''
    }
    const code = view.errorCode
    return code === null ? statusLabel.value : `${statusLabel.value} · ${code}`
})

/** 把合并后的最新事件写入视图状态。 */
function applyPendingEvent(): void {
    eventScheduled = false
    const event = pendingEvent
    pendingEvent = null
    if (!event) {
        return
    }
    const previous = task.value
    if (event.type === 'task.progress') {
        if (!previous) {
            return
        }
        // 总数只增不减，已完成不倒退：流式补页与进度节流合并时都不会让进度条回退。
        const total = Math.max(event.total ?? 0, previous.total, event.completed ?? previous.done)
        const done = Math.max(previous.done, Math.min(event.completed ?? previous.done, total))
        task.value = {
            ...previous,
            done,
            total,
            // 事件带 current 时更新，没带就保留上一条，避免进度条文字来回闪。
            current: event.current ?? previous.current,
        }
        return
    }
    if (!event.status) {
        return
    }
    const previousTotal = previous?.total ?? 0
    const nextTotal = Math.max(event.total ?? 0, previousTotal)
    const nextDone =
        event.completed !== undefined
            ? Math.min(Math.max(0, event.completed), nextTotal > 0 ? nextTotal : event.completed)
            : (previous?.done ?? 0)
    task.value = {
        status: event.status,
        done: nextDone,
        total: nextTotal,
        errorCode: previous?.errorCode ?? null,
        // 终态清掉当前条目，任务行不再显示「正在同步 xx」。
        current: event.status === 'running' ? (event.current ?? previous?.current ?? '') : '',
    }
}

/**
 * 把高频事件合并到下一帧播放，降低重渲染次数。
 *
 * @param event 引擎事件
 * @returns 无
 */
function scheduleTaskEvent(event: TaskEventLike): void {
    pendingEvent = event
    if (eventScheduled) {
        return
    }
    eventScheduled = true
    // 同一轮事件循环里的多次进度合并成一次视图更新；任务状态变化仍按帧立即反映。
    queueMicrotask(applyPendingEvent)
}

/** 订阅任务事件，实时刷新进度条数字。 */
function subscribe(): void {
    const bridge = window.picturex
    if (!bridge) {
        return
    }
    unsubscribe = bridge.engine.onEvent((event) => {
        if (event.type !== 'task.progress' && event.type !== 'task.status') {
            return
        }
        if (event.taskId !== activeTaskId.value) {
            return
        }
        scheduleTaskEvent(event)
    })
}

onMounted(subscribe)

onBeforeUnmount(() => {
    unsubscribe?.()
    unsubscribe = null
    pendingEvent = null
    eventScheduled = false
})

/**
 * 同步相册的 Pixiv 元数据。
 *
 * 只写作品资料，不下载任何图片：缺页原图由相册里的「补全缺页原图」手动触发，
 * 这里显式传 `downloadMissingPages: false`，不依赖接口默认值。
 *
 * @returns 无
 */
async function submitSync(): Promise<void> {
    if (syncing.value || !props.album.id) {
        return
    }
    syncing.value = true
    message.value = null
    error.value = null
    task.value = { status: 'running', done: 0, total: 0, errorCode: null, current: '' }
    try {
        const { taskId } = await syncPixiv(props.album.id, { downloadMissingPages: false })
        activeTaskId.value = taskId
        // 先读一次任务行，任务开始时就拿到的 total 会立刻显示出来。
        const started = await getTask(taskId)
        task.value = {
            status: started.status,
            done: started.progress,
            total: started.total,
            errorCode: started.errorCode,
            current: started.current ?? '',
        }
        // 大型相册同步可能跑几十分钟：不设固定超时，由任务事件驱动等待结束。
        const finished = await waitForTask(taskId, {
            timeoutMs: Number.POSITIVE_INFINITY,
            allowFailure: true,
        })
        task.value = {
            status: finished.status,
            done: finished.progress,
            total: finished.total,
            errorCode: finished.errorCode,
            current: '',
        }
        if (finished.status !== 'completed' && finished.status !== 'partial') {
            return
        }
        const result = finished.result as {
            linked: number
            missing: number
            failed: number
            fromCache?: number
            fetched?: number
            truncated?: boolean
            processed?: number
            truncatedReason?: 'rate-limit' | 'consecutive-failures' | 'auth'
        } | null
        // 区分「用本地缓存」与「新拉取」：让用户知道这一轮到底打了多少上游请求。
        message.value = [
            t('pixiv.syncResult', {
                linked: result?.linked ?? 0,
                missing: result?.missing ?? 0,
                failed: result?.failed ?? 0,
            }),
            t('pixiv.syncResultCache', {
                cache: result?.fromCache ?? 0,
                fetched: result?.fetched ?? 0,
            }),
            ...(finished.status === 'partial' ? [t('pixiv.syncPartial')] : []),
            ...(typeof result?.processed === 'number'
                ? [t('pixiv.syncProcessed', { done: result.processed, total: finished.total })]
                : []),
        ].join(' · ')
    } catch (caught) {
        error.value = describeIpcError(caught, t('common.error'))
    } finally {
        syncing.value = false
        activeTaskId.value = null
    }
}
</script>

<template>
    <SettingsSection :title="t('album.settings.pixivSync')">
        <div class="pixiv-sync__actions">
            <PxButton size="small" :loading="syncing" :disabled="syncing" @click="submitSync">
                {{ syncing ? t('pixiv.syncing') : t('pixiv.sync') }}
            </PxButton>
        </div>

        <div v-if="task" class="pixiv-sync__task" role="status">
            <span class="pixiv-sync__task-state">{{
                taskActive && task?.status !== 'paused' ? t('pixiv.syncing') : statusLabel
            }}</span>
            <span v-if="taskActive && task.current" class="pixiv-sync__task-current px-selectable">
                {{ t('pixiv.syncCurrent', { item: task.current }) }}
            </span>
            <span class="pixiv-sync__task-progress px-selectable">{{ progressLabel }}</span>
        </div>

        <p v-if="failureLabel" class="pixiv-sync__error" role="alert">{{ failureLabel }}</p>
        <p v-else-if="message" class="pixiv-sync__result" role="status">{{ message }}</p>
    </SettingsSection>
</template>

<style scoped>
.pixiv-sync__actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--px-space-8);
}

.pixiv-sync__task {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--px-space-8);
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
}

.pixiv-sync__task-current {
    min-width: 0;
    overflow: hidden;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.pixiv-sync__task-progress {
    color: var(--px-color-text-1);
    font-variant-numeric: tabular-nums;
}

.pixiv-sync__result {
    margin: 0;
    color: var(--px-color-success-fg);
    font-size: var(--px-font-size-12);
}

.pixiv-sync__error {
    margin: 0;
    color: var(--px-color-danger-fg);
    font-size: var(--px-font-size-12);
}
</style>
