<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { AlbumSummary, EngineEvent, TaskSummary, VectorIndexStatus } from '@picturex/contracts'
import { PxButton, PxIcon, PxProgress, PxSkeleton, PxSwitch } from '@xeonsky/app-ui'
import {
    cancelTask,
    exportVectorIndexCache,
    getVectorIndexStatus,
    listTasks,
    pauseTask,
    resumeTask,
    startAlbumIndex,
    tagAlbumAssets,
} from '../../lib/engine'
import { formatBytes, formatDateTime } from '../../lib/format'
import { t } from '../../lib/i18n'
import SettingsRow from '../settings/SettingsRow.vue'
import SettingsSection from '../settings/SettingsSection.vue'
import { describeIpcError } from '../../lib/ipc-error'

/** 一次性补齐向量的批大小。 */
const backfillLimit = 200

/** 事件合并刷新的节流间隔，毫秒。 */
const refreshThrottleMs = 200

/** 组件属性。 */
const props = withDefaults(
    defineProps<{
        /** 当前相册。 */
        album: AlbumSummary
        /** 引擎是否就绪。 */
        ready?: boolean
    }>(),
    { ready: true },
)

/** 向量索引状态。 */
const status = ref<VectorIndexStatus | null>(null)
/** 该相册最新的索引任务。 */
const task = ref<TaskSummary | null>(null)
/** 状态读取中。 */
const loading = ref(true)
/** 状态读取错误。 */
const error = ref<string | null>(null)
/** 一次性操作提示。 */
const notice = ref<string | null>(null)
/** 正在执行的操作。 */
const pending = ref<'start' | 'pause' | 'resume' | 'cancel' | 'export' | null>(null)
/** 仅补向量：开启后开始按钮改为一次性补齐缺失向量。 */
const vectorOnly = ref(false)
/** 已点击取消、但引擎尚未落到 cancelled 的索引任务，用来即时反馈并锁住按钮。 */
const cancelling = ref(false)
/** 事件订阅取消函数。 */
let unsubscribe: (() => void) | undefined
/** 节流刷新定时器。 */
let refreshTimer: ReturnType<typeof setTimeout> | undefined

/** 已索引覆盖率百分比。 */
const coverage = computed(() => {
    const value = status.value
    if (!value || value.total <= 0) {
        return 0
    }
    return Math.min(100, Math.round((value.indexed / value.total) * 100))
})

/**
 * 归一化进度。
 *
 * total 在流式导入与分析并行时仍会增长，完成数一律钳在总数之内。
 *
 * @param completed 引擎上报的已完成数量
 * @param total 引擎上报的总数量
 * @returns 归一化后的完成数与总数
 */
function normalizeProgress(completed: number, total: number): { progress: number; total: number } {
    const done = Number.isFinite(completed) ? Math.max(0, Math.floor(completed)) : 0
    const reported = Number.isFinite(total) ? Math.max(0, Math.floor(total)) : 0
    const safeTotal = Math.max(done, reported)
    return { progress: Math.min(done, safeTotal), total: safeTotal }
}

/** 索引任务进度视图：已完成、总数与百分比。 */
const taskProgress = computed(() => {
    const value = task.value
    if (!value) {
        return { done: 0, total: 0, percent: 0 }
    }
    const normalized = normalizeProgress(value.progress, value.total)
    const percent =
        normalized.total > 0
            ? Math.min(100, Math.max(0, Math.round((normalized.progress / normalized.total) * 100)))
            : 0
    return { done: normalized.progress, total: normalized.total, percent }
})

/** 任务状态文案；没有任务时为「未开始」。 */
const taskStatusText = computed(() => {
    if (cancelling.value) {
        return t('album.pipeline.cancelling')
    }
    return task.value ? t(`tasks.status.${task.value.status}`) : t('album.pipeline.never')
})

/** 状态徽标色调后缀。 */
const taskBadgeTone = computed(() => {
    if (cancelling.value) {
        return 'paused'
    }
    const status = task.value?.status
    switch (status) {
        case 'running':
        case 'pending':
            return 'active'
        case 'paused':
            return 'paused'
        case 'completed':
            return 'done'
        case 'failed':
        case 'cancelled':
        case 'interrupted':
            return 'error'
        default:
            return 'idle'
    }
})

/**
 * 从任务的负载或结果里读出推理设备名。
 *
 * payload.device 是启动索引时解析出的运行时设备，result.device 是实际使用的设备，
 * 两者都可能缺失（旧任务或解析失败），因此逐级容错。
 *
 * @param value 任务负载或结果
 * @returns 设备名；没有时为 null
 */
function readDevice(value: unknown): string | null {
    if (!value || typeof value !== 'object') {
        return null
    }
    const device = (value as { device?: unknown }).device
    return typeof device === 'string' && device.trim().length > 0 ? device.trim() : null
}

/** 推理设备文案：payload.device → result.device → 「—」。 */
const deviceText = computed(() => {
    const value = task.value
    const device = readDevice(value?.payload) ?? readDevice(value?.result)
    if (device === null) {
        return '—'
    }
    if (device === 'dml') {
        return t('album.pipeline.indexDeviceDml')
    }
    if (device === 'cpu') {
        return t('album.pipeline.indexDeviceCpu')
    }
    return device
})

/** 索引任务进度条状态。 */
const taskTone = computed<'normal' | 'active' | 'success' | 'exception'>(() => {
    const value = task.value
    if (!value) {
        return 'normal'
    }
    if (
        value.status === 'failed' ||
        value.status === 'cancelled' ||
        value.status === 'interrupted'
    ) {
        return 'exception'
    }
    if (value.status === 'running' || value.status === 'pending') {
        return 'active'
    }
    return 'success'
})

/** 是否存在排队、运行或暂停中的索引任务。 */
const taskActive = computed(() => {
    const value = task.value
    if (!value) {
        return false
    }
    return value.status === 'pending' || value.status === 'running' || value.status === 'paused'
})

/** 是否可以开始（无活动任务且相册非空）。 */
const canStart = computed(() => !taskActive.value && props.album.assetCount > 0)

/** 开始按钮文案：已有进行中的索引任务时显示进行中，按钮同时置灰。 */
const startLabel = computed(() => {
    const value = task.value
    if (taskActive.value) {
        return value?.status === 'paused' ? t('tasks.status.paused') : t('album.index.inProgress')
    }
    return vectorOnly.value ? t('album.index.backfill') : t('album.index.start')
})

/** 缓存概况文案。 */
const cacheText = computed(() => {
    const cache = status.value?.cache ?? null
    if (!cache) {
        return t('album.index.cacheNone')
    }
    const time = formatDateTime(cache.exportedAt, { dateStyle: 'short', timeStyle: 'short' })
    return t('album.index.cacheValue', {
        vectors: cache.vectors,
        size: formatBytes(cache.bytes),
        time,
    })
})

/** 本批结果摘要；没有结果时为 null。 */
const resultText = computed(() => {
    const result = task.value?.result
    if (!result || typeof result !== 'object') {
        return null
    }
    const indexed = (result as { indexed?: unknown }).indexed
    if (typeof indexed !== 'number') {
        return null
    }
    return t('album.index.result', { indexed })
})

/** 读取向量索引状态与最新索引任务。 */
async function refresh(): Promise<void> {
    if (!props.ready) {
        loading.value = false
        return
    }
    loading.value = true
    try {
        const [nextStatus, page] = await Promise.all([
            getVectorIndexStatus(props.album.id),
            listTasks(undefined, props.album.id, 50),
        ])
        status.value = nextStatus
        task.value = page.items.find((item) => item.type === 'index') ?? null
        // 任务已落到终态或消失时，取消中的本地标记随之失效。
        const current = task.value
        if (
            !current ||
            (current.status !== 'pending' &&
                current.status !== 'running' &&
                current.status !== 'paused')
        ) {
            cancelling.value = false
        }
        error.value = null
    } catch (caught) {
        error.value = describeIpcError(caught, t('album.index.loadFailed'))
    } finally {
        loading.value = false
    }
}

/** 合并短时间内的多次全量刷新。 */
function scheduleRefresh(): void {
    if (refreshTimer !== undefined) {
        return
    }
    refreshTimer = setTimeout(() => {
        refreshTimer = undefined
        void refresh()
    }, refreshThrottleMs)
}

/**
 * 处理引擎任务事件：当前索引任务就地更新，其余任务节流后刷新。
 *
 * @param event 引擎事件
 * @returns 无
 */
function onTaskEvent(event: EngineEvent): void {
    if (event.type !== 'task.progress' && event.type !== 'task.status') {
        return
    }
    const current = task.value
    if (!current || current.id !== event.taskId) {
        scheduleRefresh()
        return
    }
    if (event.type === 'task.progress') {
        const normalized = normalizeProgress(event.completed, event.total)
        task.value = { ...current, progress: normalized.progress, total: normalized.total }
        return
    }
    if (event.status === 'cancelled') {
        cancelling.value = false
    }
    task.value = { ...current, status: event.status }
    scheduleRefresh()
}

/**
 * 开始索引：常规模式创建后台任务，仅补向量模式执行一次性批处理。
 *
 * @returns 无
 */
async function start(): Promise<void> {
    if (pending.value !== null || !canStart.value) {
        return
    }
    pending.value = 'start'
    error.value = null
    notice.value = null
    try {
        if (vectorOnly.value) {
            const result = await tagAlbumAssets(
                props.album.id,
                undefined,
                backfillLimit,
                'zero-shot',
                true,
            )
            notice.value = t('album.index.backfilled', { count: result.indexed })
        } else {
            await startAlbumIndex(props.album.id)
            notice.value = t('album.pipeline.indexQueued')
        }
        await refresh()
    } catch (caught) {
        error.value = describeIpcError(caught, t('common.error'))
    } finally {
        pending.value = null
    }
}

/**
 * 执行任务控制动作。
 *
 * @param action 动作类型
 * @returns 无
 */
async function control(action: 'pause' | 'resume' | 'cancel'): Promise<void> {
    const current = task.value
    if (!current || pending.value !== null || cancelling.value) {
        return
    }
    pending.value = action
    error.value = null
    notice.value = null
    // 取消要等引擎在下一张资产处停下，先本地标记，避免重复点击与「没反应」的观感。
    if (action === 'cancel') {
        cancelling.value = true
    }
    try {
        if (action === 'pause') {
            await pauseTask(current.id)
        } else if (action === 'resume') {
            await resumeTask(current.id)
        } else {
            await cancelTask(current.id)
        }
        await refresh()
    } catch (caught) {
        if (action === 'cancel') {
            cancelling.value = false
        }
        error.value = describeIpcError(caught, t('common.error'))
    } finally {
        pending.value = null
    }
}

/** 把向量索引缓存导出到相册根目录。 */
async function exportCache(): Promise<void> {
    if (pending.value !== null) {
        return
    }
    pending.value = 'export'
    error.value = null
    notice.value = null
    try {
        status.value = await exportVectorIndexCache(props.album.id)
        notice.value = t('album.index.exported')
    } catch (caught) {
        error.value = describeIpcError(caught, t('common.error'))
    } finally {
        pending.value = null
    }
}

watch(
    () => props.album.id,
    () => {
        notice.value = null
        vectorOnly.value = false
        void refresh()
    },
)

onMounted(() => {
    unsubscribe = window.picturex.engine.onEvent(onTaskEvent)
    void refresh()
})

onBeforeUnmount(() => {
    unsubscribe?.()
    unsubscribe = undefined
    if (refreshTimer !== undefined) {
        clearTimeout(refreshTimer)
        refreshTimer = undefined
    }
})
</script>

<template>
    <SettingsSection :title="t('album.index.title')" :hint="t('album.index.hint')" wide>
        <p v-if="!props.ready" class="index__hint" role="status">
            {{ t('album.pipeline.notReadyHint') }}
        </p>
        <template v-else>
            <p v-if="error" class="index__error" role="alert">{{ error }}</p>
            <p v-else-if="notice" class="index__notice" role="status">{{ notice }}</p>
            <!-- 首次读取索引状态时先占住正文高度，数据到达后卡片不再突然抽长。 -->
            <div
                v-if="loading && !status"
                class="index__body"
                role="status"
                :aria-label="t('common.loading')"
            >
                <PxSkeleton :rows="6" />
            </div>
            <div v-else class="index__body">
                <SettingsRow :label="t('album.index.model')">
                    <code class="index__code">{{ status?.modelId || t('common.loading') }}</code>
                </SettingsRow>
                <SettingsRow
                    :label="t('album.index.dim')"
                    :hint="t('album.index.dimHint', { quant: status?.quant ?? '—' })"
                >
                    <span class="index__value">{{ status?.dim ?? 0 }}</span>
                </SettingsRow>
                <div class="index__group">
                    <SettingsRow
                        :label="t('album.index.covered')"
                        :hint="t('album.index.coveredHint')"
                    >
                        <span class="index__value">
                            {{
                                t('album.index.counts', {
                                    indexed: status?.indexed ?? 0,
                                    total: status?.total ?? 0,
                                })
                            }}
                        </span>
                    </SettingsRow>
                    <PxProgress :percent="coverage" :show-info="false" />
                </div>
                <SettingsRow :label="t('album.index.stale')" :hint="t('album.index.staleHint')">
                    <span class="index__value">{{ status?.stale ?? 0 }}</span>
                </SettingsRow>
                <SettingsRow :label="t('album.index.cache')">
                    <span class="index__value index__value--wrap">{{ cacheText }}</span>
                </SettingsRow>

                <div class="index__group">
                    <SettingsRow
                        :label="t('album.index.progress')"
                        :hint="task ? '' : t('album.index.noTask')"
                    >
                        <span class="index__value index__value--wrap">
                            <span class="index__badge" :class="`index__badge--${taskBadgeTone}`">
                                {{ taskStatusText }}
                            </span>
                            {{
                                t('album.index.progressValue', {
                                    done: taskProgress.done,
                                    total: taskProgress.total,
                                    percent: taskProgress.percent,
                                })
                            }}
                        </span>
                    </SettingsRow>
                    <PxProgress
                        :percent="taskProgress.percent"
                        :status="taskTone"
                        :show-info="false"
                    />
                </div>
                <SettingsRow :label="t('album.index.device')" :hint="t('album.index.deviceHint')">
                    <span class="index__value">{{ deviceText }}</span>
                </SettingsRow>
                <p v-if="resultText" class="index__hint">{{ resultText }}</p>

                <SettingsRow
                    :label="t('album.index.vectorOnly')"
                    :hint="t('album.index.vectorOnlyHint')"
                >
                    <PxSwitch v-model="vectorOnly" :aria-label="t('album.index.vectorOnly')" />
                </SettingsRow>

                <div class="index__actions">
                    <PxButton
                        v-if="props.album.assetCount > 0"
                        type="primary"
                        size="small"
                        :loading="pending === 'start'"
                        :disabled="!canStart || pending !== null"
                        @click="start"
                    >
                        <PxIcon name="play" :size="14" />
                        {{ startLabel }}
                    </PxButton>
                    <PxButton
                        v-if="task?.status === 'running'"
                        size="small"
                        :disabled="pending !== null"
                        @click="control('pause')"
                    >
                        <PxIcon name="pause" :size="14" />
                        {{ t('album.pipeline.pause') }}
                    </PxButton>
                    <PxButton
                        v-if="task?.status === 'paused'"
                        size="small"
                        :disabled="pending !== null"
                        @click="control('resume')"
                    >
                        <PxIcon name="play" :size="14" />
                        {{ t('album.pipeline.resume') }}
                    </PxButton>
                    <PxButton
                        v-if="taskActive"
                        size="small"
                        :loading="cancelling"
                        :disabled="pending !== null || cancelling"
                        @click="control('cancel')"
                    >
                        <PxIcon name="stop" :size="14" />
                        {{ t('album.pipeline.cancel') }}
                    </PxButton>
                    <PxButton
                        size="small"
                        :loading="pending === 'export'"
                        :disabled="pending !== null"
                        @click="exportCache"
                    >
                        <PxIcon name="folder" :size="14" />
                        {{ t('album.index.export') }}
                    </PxButton>
                </div>
            </div>
        </template>
    </SettingsSection>
</template>

<style scoped>
.index__code {
    overflow: hidden;
    max-width: 100%;
    padding: var(--px-space-2) var(--px-space-8);
    border-radius: var(--px-radius-8);
    background: var(--px-color-bg-2);
    color: var(--px-color-text-2);
    font-family: ui-monospace, monospace;
    font-size: var(--px-font-size-12);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.index__value {
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    font-variant-numeric: tabular-nums;
}

.index__value--wrap {
    text-wrap: pretty;
}

.index__badge {
    display: inline-block;
    margin-inline-end: var(--px-space-4);
    padding: 0 var(--px-space-8);
    border-radius: var(--px-radius-20);
    background: var(--px-color-bg-2);
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    line-height: 20px;
}

.index__badge--active {
    background: color-mix(in srgb, var(--px-color-brand) 12%, transparent);
    color: var(--px-color-brand);
}

.index__badge--paused {
    background: color-mix(in srgb, var(--px-color-warning) 12%, transparent);
    color: var(--px-color-warning-fg);
}

.index__badge--done {
    background: color-mix(in srgb, var(--px-color-success) 12%, transparent);
    color: var(--px-color-success-fg);
}

.index__badge--error {
    background: color-mix(in srgb, var(--px-color-danger) 12%, transparent);
    color: var(--px-color-danger-fg);
}

/* 分组内部（设置行 + 进度条）保持 8px 贴紧；分组之间由正文 gap 负责，不再叠外边距。 */
.index__group {
    display: flex;
    min-width: 0;
    flex-direction: column;
    gap: var(--px-space-8);
}

.index__body {
    display: flex;
    min-width: 0;
    flex-direction: column;
    gap: var(--px-section-row-gap);
}

.index__actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--px-space-8);
}

.index__hint {
    margin: 0;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-normal);
}

.index__error {
    margin: 0;
    color: var(--px-color-danger-fg);
    font-size: var(--px-font-size-12);
}

.index__notice {
    margin: 0;
    color: var(--px-color-success-fg);
    font-size: var(--px-font-size-12);
}
</style>
