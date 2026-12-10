<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import type { AlbumSummary, TaskStatus } from '@picturex/contracts'
import { PxButton, PxSwitch } from '@xeonsky/app-ui'
import { getTask, waitForTask } from '@picturex/renderer/lib/engine'
import { syncPixiv } from '../api/pixiv'
import { setAlbumPixivMode } from '../api/albums'
import { t } from '@picturex/renderer/lib/i18n'
import SettingsRow from '@picturex/renderer/components/settings/SettingsRow.vue'
import SettingsSection from '@picturex/renderer/components/settings/SettingsSection.vue'
import { describeIpcError } from '@picturex/renderer/lib/ipc-error'

/** 组件属性。 */
const props = defineProps<{
    /** 目标相册 */
    album: AlbumSummary
}>()

/** 组件事件。 */
const emit = defineEmits<{
    /** 相册 Pixiv 模式更新后回传最新摘要 */
    updated: [album: AlbumSummary]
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
const toggling = ref(false)
const message = ref<string | null>(null)
const error = ref<string | null>(null)
const task = ref<SyncTaskView | null>(null)
/** 当前正在跟踪的任务 ID；事件订阅据此过滤无关任务。 */
const activeTaskId = ref<string | null>(null)
let unsubscribe: (() => void) | null = null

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
        const previous = task.value
        if (event.type === 'task.progress') {
            if (!previous) {
                return
            }
            // 总数只增不减：流式筛选时后续事件可能先到，保留已知的最大总数。
            task.value = {
                ...previous,
                done: event.completed,
                total: event.total > previous.total ? event.total : previous.total,
                // 事件带 current 时更新，没带就保留上一条，避免进度条文字来回闪。
                current: event.current ?? previous.current,
            }
            return
        }
        task.value = {
            status: event.status,
            done: previous?.done ?? 0,
            total: previous?.total ?? 0,
            errorCode: previous?.errorCode ?? null,
            // 终态清掉当前条目，任务行不再显示「正在同步 xx」。
            current: event.status === 'running' ? (previous?.current ?? '') : '',
        }
    })
}

onMounted(subscribe)

onBeforeUnmount(() => {
    unsubscribe?.()
    unsubscribe = null
})

/**
 * 切换相册的 Pixiv 模式。
 *
 * @param value 开关目标值
 * @returns 无
 */
async function onToggle(value: boolean): Promise<void> {
    if (toggling.value) {
        return
    }
    toggling.value = true
    error.value = null
    message.value = null
    try {
        emit('updated', await setAlbumPixivMode(props.album.id, value))
    } catch (caught) {
        error.value = describeIpcError(caught, t('common.error'))
    } finally {
        toggling.value = false
    }
}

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
    <SettingsSection :title="t('album.settings.category.pixiv')">
        <SettingsRow :label="t('album.settings.pixiv')" :hint="t('pixiv.modeHint')">
            <PxSwitch
                :model-value="props.album.pixivMode"
                :disabled="toggling"
                @update:model-value="onToggle"
            />
        </SettingsRow>

        <div v-if="props.album.pixivMode" class="pixiv-sync__actions">
            <PxButton size="small" :loading="syncing" :disabled="syncing" @click="submitSync">
                {{ syncing ? t('pixiv.syncing') : t('pixiv.sync') }}
            </PxButton>
        </div>

        <div v-if="task" class="pixiv-sync__task" role="status">
            <span class="pixiv-sync__task-state">{{
                taskActive ? t('pixiv.syncing') : statusLabel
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
    margin-block-start: var(--px-space-12);
    gap: var(--px-space-8);
}

.pixiv-sync__task {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-block-start: var(--px-space-8);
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
    margin: var(--px-space-8) 0 0;
    color: var(--px-color-success-fg);
    font-size: var(--px-font-size-12);
}

.pixiv-sync__error {
    margin: var(--px-space-8) 0 0;
    color: var(--px-color-danger-fg);
    font-size: var(--px-font-size-12);
}
</style>
