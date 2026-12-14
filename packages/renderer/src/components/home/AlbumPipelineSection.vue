<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import type { AlbumSummary, EngineEvent, TaskStatus, TaskSummary } from '@picturex/contracts'
import { PxButton, PxIcon, PxProgress } from '@xeonsky/app-ui'
import {
    cancelTask,
    listTasks,
    pauseTask,
    resumeTask,
    retryTask,
    startAlbumAnalyze,
    purgeThumbnails,
    startAlbumIndex,
    warmThumbnails,
} from '../../lib/engine'
import { t } from '../../lib/i18n'
import SettingsSection from '../settings/SettingsSection.vue'
import { describeIpcError } from '../../lib/ipc-error'

/** 入库后处理的四个阶段，按执行顺序排列。 */
type PipelineStage = 'import' | 'analyze' | 'warm' | 'index'

/** 阶段顺序。 */
const stages: readonly PipelineStage[] = ['import', 'analyze', 'warm', 'index']

/** 任务事件合并刷新的节流间隔，毫秒。 */
const refreshThrottleMs = 200

/** 一次性拉取的相册任务条数，足够覆盖每个阶段的最新一条。 */
const taskPageSize = 100

/** 组件属性。 */
const props = withDefaults(
    defineProps<{
        /** 当前相册。 */
        album: AlbumSummary
        /** 引擎是否就绪；未就绪时只展示占位说明。 */
        ready?: boolean
    }>(),
    { ready: true },
)

/** 每个阶段的最新任务；没有任务时为 null。 */
const tasks = reactive<Record<PipelineStage, TaskSummary | null>>({
    import: null,
    analyze: null,
    warm: null,
    index: null,
})

/** 是否正在读取任务列表。 */
const loading = ref(true)
/** 任务列表读取错误。 */
const error = ref<string | null>(null)
/** 正在执行的阶段，用于禁用该行按钮。 */
const pendingStage = ref<PipelineStage | null>(null)
/** 一次性提示（例如已加入任务中心）。 */
const notice = ref<string | null>(null)

/**
 * 已点击取消、但引擎尚未落到 cancelled 的任务 ID。
 *
 * 引擎要在当前这批资产结束后才会把状态写成 cancelled，中间这段时间状态仍是
 * running / paused，如果不做本地标记，用户会以为「点了没反应」而反复点击。
 */
const cancelling = reactive<Record<string, true>>({})

/** 任一行正在执行动作或整表刷新中，用来禁用全部操作按钮。 */
// 只按行内动作置忙：整表刷新中（尤其流式导入每 200ms 一次）不应把按钮闪一下。
const busy = computed(() => pendingStage.value !== null)

/** 事件订阅取消函数。 */
let unsubscribe: (() => void) | undefined
/** 节流刷新定时器。 */
let refreshTimer: ReturnType<typeof setTimeout> | undefined

/** 相册为空时整卡只显示占位说明。 */
const isEmpty = computed(() => props.album.assetCount === 0)

/**
 * 归一化进度。
 *
 * 分析任务与导入并行后，total 会在处理过程中逐步增长；把完成数钳在总数之内，
 * 保证 done/total 与百分比都不会出现「已完成超过总数」。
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

/**
 * 任务进度的统一视图：已完成、总数与百分比。
 *
 * 进度条与 done/total 文案都从这里取数，避免两处各自换算出现不一致。
 *
 * @param task 任务；为空时全部为 0
 * @returns 进度视图
 */
function progressOf(task: TaskSummary | null): { done: number; total: number; percent: number } {
    if (!task) {
        return { done: 0, total: 0, percent: 0 }
    }
    const normalized = normalizeProgress(task.progress, task.total)
    const percent =
        normalized.total > 0
            ? Math.min(100, Math.max(0, Math.round((normalized.progress / normalized.total) * 100)))
            : 0
    return { done: normalized.progress, total: normalized.total, percent }
}

/**
 * done/total 文案。
 *
 * @param task 任务
 * @returns 已本地化的计数文案
 */
function countsTextOf(task: TaskSummary | null): string {
    const view = progressOf(task)
    return t('album.pipeline.counts', { done: view.done, total: view.total })
}

/**
 * 进度条状态。
 *
 * @param task 任务
 * @returns PxProgress 的状态值
 */
function progressToneOf(task: TaskSummary | null): 'normal' | 'active' | 'success' | 'exception' {
    if (!task) {
        return 'normal'
    }
    if (task.status === 'failed' || task.status === 'cancelled' || task.status === 'interrupted') {
        return 'exception'
    }
    if (task.status === 'running' || task.status === 'pending') {
        return 'active'
    }
    return 'success'
}

/**
 * 状态徽标的色调后缀。
 *
 * @param status 任务状态；为空表示未开始
 * @returns 样式后缀
 */
function badgeToneOf(status: TaskStatus | null): string {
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
}

/**
 * 任务是否处于「已点击取消、等待引擎收尾」的中间态。
 *
 * @param task 任务；为空时为假
 * @returns 是否取消中
 */
function isCancelling(task: TaskSummary | null): boolean {
    return task !== null && cancelling[task.id] === true
}

/**
 * 状态文案。
 *
 * @param task 任务
 * @returns 已本地化的状态名
 */
function statusTextOf(task: TaskSummary | null): string {
    return task ? t(`tasks.status.${task.status}`) : t('album.pipeline.never')
}

/**
 * 徽标文案：取消中优先于任务自身状态，给出即时反馈。
 *
 * @param task 任务
 * @returns 已本地化的徽标文案
 */
function badgeTextOf(task: TaskSummary | null): string {
    return isCancelling(task) ? t('album.pipeline.cancelling') : statusTextOf(task)
}

/**
 * 徽标色调：取消中沿用警告色，与「已暂停」同一档明度差，不引入新颜色。
 *
 * @param task 任务
 * @returns 样式后缀
 */
function badgeToneFor(task: TaskSummary | null): string {
    return isCancelling(task) ? 'paused' : badgeToneOf(task?.status ?? null)
}

/**
 * 从任务的负载或结果里读出推理设备名。
 *
 * 引擎在启动索引任务时把运行时设备写进 payload.device，任务完成后再把实际使用的
 * 设备写进 result.device；两处都可能缺失，因此需要容错。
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

/**
 * 推理设备文案：payload.device → result.device → 「—」。
 *
 * @param task 任务
 * @returns 已本地化的设备说明值
 */
function deviceTextOf(task: TaskSummary | null): string {
    const device = readDevice(task?.payload) ?? readDevice(task?.result)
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
}

/**
 * 阶段名称。
 *
 * @param stage 阶段标识
 * @returns 本地化名称
 */
function stageLabelOf(stage: PipelineStage): string {
    return t(`album.pipeline.${stage}`)
}

/**
 * 阶段说明。
 *
 * @param stage 阶段标识
 * @returns 本地化说明
 */
function stageHintOf(stage: PipelineStage): string {
    return t(`album.pipeline.${stage}Hint`)
}

/**
 * 是否需要展示暂停按钮。
 *
 * @param task 任务
 * @returns 是否可暂停
 */
function canPause(task: TaskSummary | null): boolean {
    return task?.status === 'running'
}

/**
 * 是否需要展示继续按钮。
 *
 * @param task 任务
 * @returns 是否可继续
 */
function canResume(task: TaskSummary | null): boolean {
    return task?.status === 'paused'
}

/**
 * 是否需要展示取消按钮。
 *
 * @param task 任务
 * @returns 是否可取消
 */
function canCancel(task: TaskSummary | null): boolean {
    if (!task) {
        return false
    }
    return task.status === 'pending' || task.status === 'running' || task.status === 'paused'
}

/**
 * 是否需要展示重试按钮。
 *
 * 分析任务改用「开始 / 继续分析」入口：它按相册待分析状态补跑剩余资产，
 * 比原样重放旧任务更可靠，因此这里不再显示重试。
 *
 * @param stage 阶段标识
 * @param task 任务
 * @returns 是否可重试
 */
function canRetry(stage: PipelineStage, task: TaskSummary | null): boolean {
    if (!task || stage === 'analyze') {
        return false
    }
    return task.status === 'failed' || task.status === 'cancelled' || task.status === 'interrupted'
}

/**
 * 判断某行是否允许「开始分析 / 生成缩略图 / 开始索引」这类新建任务的动作。
 *
 * 导入没有独立入口，只能由导入流程创建；分析、缩略图与索引在没有进行中的任务时
 * 都可以再跑一次——分析按相册待分析状态补齐，缩略图与索引则是整册重跑。
 *
 * @param stage 阶段标识
 * @param task 该阶段最新任务
 * @returns 是否显示新建动作
 */
function canCreate(stage: PipelineStage, task: TaskSummary | null): boolean {
    if (isEmpty.value || stage === 'import') {
        return false
    }
    if (stage === 'analyze') {
        return (
            task === null ||
            (task.status !== 'running' && task.status !== 'pending' && task.status !== 'paused')
        )
    }
    return task === null || task.status === 'completed'
}

/**
 * 是否展示「重建缩略图」。
 *
 * 缩略图行有排队或运行中的任务时不展示，避免与任务中心的同一批工作量冲突；
 * 已完成、失败、取消和尚未开始时都可以重建。
 *
 * @param task 该阶段最新任务
 * @returns 是否展示重建入口
 */
function canRebuild(task: TaskSummary | null): boolean {
    if (isEmpty.value) {
        return false
    }
    if (!task) {
        return true
    }
    return task.status !== 'pending' && task.status !== 'running' && task.status !== 'paused'
}

/**
 * 重建整册缩略图：先清空索引，再按当前质量重新预热。
 *
 * @returns 无
 */
async function rebuildThumbnails(): Promise<void> {
    if (pendingStage.value !== null) {
        return
    }
    pendingStage.value = 'warm'
    error.value = null
    notice.value = null
    try {
        await purgeThumbnails(props.album.id)
        await warmThumbnails(props.album.id)
        notice.value = t('thumbnails.rebuildQueued')
        await refresh()
    } catch (caught) {
        error.value = describeIpcError(caught, t('common.error'))
    } finally {
        pendingStage.value = null
    }
}

/**
 * 分析行的新建动作文案：之前有任务时用「继续分析」，否则用「开始分析」。
 *
 * @param task 该阶段最新任务
 * @returns 本地化按钮文案
 */
function analyzeActionOf(task: TaskSummary | null): string {
    return task ? t('album.pipeline.resumeAnalyze') : t('album.pipeline.startAnalyze')
}

/** 读取该相册的任务列表，并把每个阶段的最新一条写入本地状态。 */
async function refresh(): Promise<void> {
    if (!props.ready) {
        loading.value = false
        return
    }
    loading.value = true
    try {
        const page = await listTasks(undefined, props.album.id, taskPageSize)
        for (const stage of stages) {
            const latest = page.items.find((item) => item.type === stage)
            tasks[stage] = latest ?? null
        }
        // 任务已经落到终态（或已不可见）时，本地「取消中」标记随之失效。
        for (const id of Object.keys(cancelling)) {
            const found = page.items.find((item) => item.id === id)
            if (
                !found ||
                found.status === 'cancelled' ||
                found.status === 'completed' ||
                found.status === 'failed' ||
                found.status === 'interrupted'
            ) {
                delete cancelling[id]
            }
        }
        error.value = null
    } catch (caught) {
        error.value = describeIpcError(caught, t('album.pipeline.loadFailed'))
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
 * 处理引擎任务事件：已跟踪的任务就地增量更新，其余任务节流后整表刷新。
 *
 * @param event 引擎事件
 * @returns 无
 */
function onTaskEvent(event: EngineEvent): void {
    if (event.type !== 'task.progress' && event.type !== 'task.status') {
        return
    }
    const stage = stages.find((item) => tasks[item]?.id === event.taskId)
    if (!stage) {
        // 新任务（刚由本组件或导入流程创建）先整表刷新一次，拿到类型与相册归属。
        scheduleRefresh()
        return
    }
    const current = tasks[stage]
    if (!current) {
        return
    }
    if (event.type === 'task.progress') {
        // total 在流式导入时会增长，这里统一钳一遍，避免 done > total 或百分比溢出。
        const normalized = normalizeProgress(event.completed, event.total)
        tasks[stage] = { ...current, progress: normalized.progress, total: normalized.total }
        return
    }
    if (event.status === 'cancelled') {
        delete cancelling[event.taskId]
    }
    tasks[stage] = { ...current, status: event.status }
    // 状态变化后补一次全量刷新，取回 result 与 errorCode。
    scheduleRefresh()
}

/**
 * 执行行内动作并刷新列表。
 *
 * @param stage 阶段标识
 * @param action 动作
 * @returns 无
 */
async function runAction(
    stage: PipelineStage,
    action: 'pause' | 'resume' | 'cancel' | 'retry',
): Promise<void> {
    const task = tasks[stage]
    if (!task || pendingStage.value !== null || isCancelling(task)) {
        return
    }
    pendingStage.value = stage
    error.value = null
    notice.value = null
    // 取消是异步的：先本地置为「取消中」，行内徽标立刻变化，按钮不再可点。
    if (action === 'cancel') {
        cancelling[task.id] = true
    }
    try {
        if (action === 'pause') {
            await pauseTask(task.id)
        } else if (action === 'resume') {
            await resumeTask(task.id)
        } else if (action === 'cancel') {
            await cancelTask(task.id)
        } else {
            await retryTask(task.id)
        }
        await refresh()
    } catch (caught) {
        if (action === 'cancel') {
            delete cancelling[task.id]
        }
        error.value = describeIpcError(caught, t('common.error'))
    } finally {
        pendingStage.value = null
    }
}

/**
 * 为一个阶段新建任务：分析按待分析状态补齐，缩略图走整册预热，索引走索引路由。
 *
 * @param stage 阶段标识
 * @returns 无
 */
async function createTask(stage: PipelineStage): Promise<void> {
    if (pendingStage.value !== null) {
        return
    }
    pendingStage.value = stage
    error.value = null
    notice.value = null
    try {
        if (stage === 'analyze') {
            const result = await startAlbumAnalyze(props.album.id)
            notice.value =
                result.taskId === null
                    ? t('album.pipeline.analyzeNone')
                    : t('album.pipeline.analyzeQueued', { count: result.pending })
        } else if (stage === 'warm') {
            await warmThumbnails(props.album.id)
            notice.value = t('thumbnails.queued')
        } else if (stage === 'index') {
            await startAlbumIndex(props.album.id)
            notice.value = t('album.pipeline.indexQueued')
        }
        await refresh()
    } catch (caught) {
        error.value = describeIpcError(caught, t('common.error'))
    } finally {
        pendingStage.value = null
    }
}

watch(
    () => props.album.id,
    () => {
        notice.value = null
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
    <SettingsSection :title="t('album.pipeline.title')" :hint="t('album.pipeline.hint')" wide>
        <p v-if="!props.ready" class="pipeline__empty" role="status">
            {{ t('album.pipeline.notReadyHint') }}
        </p>
        <p v-else-if="isEmpty" class="pipeline__empty" role="status">
            {{ t('album.pipeline.emptyHint') }}
        </p>
        <template v-else>
            <p v-if="error" class="pipeline__error" role="alert">{{ error }}</p>
            <p v-else-if="notice" class="pipeline__notice" role="status">{{ notice }}</p>

            <div v-for="stage in stages" :key="stage" class="pipeline__row">
                <div class="pipeline__head">
                    <span class="pipeline__label">{{ stageLabelOf(stage) }}</span>
                    <span
                        class="pipeline__badge"
                        :class="`pipeline__badge--${badgeToneFor(tasks[stage])}`"
                    >
                        {{ badgeTextOf(tasks[stage]) }}
                    </span>
                    <span v-if="tasks[stage]" class="pipeline__counts">
                        {{ countsTextOf(tasks[stage]) }}
                    </span>
                </div>
                <PxProgress
                    :percent="progressOf(tasks[stage]).percent"
                    :status="progressToneOf(tasks[stage])"
                    :show-info="false"
                />
                <p v-if="stage === 'index'" class="pipeline__device">
                    {{
                        t('album.pipeline.indexDevice', {
                            device: deviceTextOf(tasks[stage]),
                        })
                    }}
                </p>
                <p class="pipeline__hint">{{ stageHintOf(stage) }}</p>
                <p v-if="stage === 'warm' && canRebuild(tasks[stage])" class="pipeline__hint">
                    {{ t('thumbnails.rebuildHint') }}
                </p>
                <div class="pipeline__actions">
                    <PxButton
                        v-if="canPause(tasks[stage])"
                        size="small"
                        :disabled="busy"
                        @click="runAction(stage, 'pause')"
                    >
                        <PxIcon name="pause" :size="14" />
                        {{ t('album.pipeline.pause') }}
                    </PxButton>
                    <PxButton
                        v-if="canResume(tasks[stage])"
                        size="small"
                        :disabled="busy"
                        @click="runAction(stage, 'resume')"
                    >
                        <PxIcon name="play" :size="14" />
                        {{ t('album.pipeline.resume') }}
                    </PxButton>
                    <PxButton
                        v-if="canCancel(tasks[stage])"
                        size="small"
                        :loading="isCancelling(tasks[stage])"
                        :disabled="busy || isCancelling(tasks[stage])"
                        @click="runAction(stage, 'cancel')"
                    >
                        <PxIcon name="stop" :size="14" />
                        {{ t('album.pipeline.cancel') }}
                    </PxButton>
                    <PxButton
                        v-if="canRetry(stage, tasks[stage])"
                        size="small"
                        :disabled="busy"
                        @click="runAction(stage, 'retry')"
                    >
                        <PxIcon name="restore" :size="14" />
                        {{ t('album.pipeline.retry') }}
                    </PxButton>
                    <PxButton
                        v-if="stage === 'warm' && canRebuild(tasks[stage])"
                        size="small"
                        :loading="pendingStage === 'warm'"
                        :disabled="busy"
                        @click="rebuildThumbnails"
                    >
                        <PxIcon name="refresh" :size="14" />
                        {{ t('thumbnails.rebuild') }}
                    </PxButton>
                    <PxButton
                        v-if="canCreate(stage, tasks[stage])"
                        size="small"
                        :loading="pendingStage === stage"
                        :disabled="busy"
                        @click="createTask(stage)"
                    >
                        <PxIcon name="play" :size="14" />
                        {{
                            stage === 'analyze'
                                ? analyzeActionOf(tasks[stage])
                                : stage === 'warm'
                                  ? t('album.pipeline.warm')
                                  : t('album.pipeline.startIndex')
                        }}
                    </PxButton>
                </div>
            </div>
        </template>
    </SettingsSection>
</template>

<style scoped>
/* 阶段之间只用间距分组：分组间距由分区正文的 --px-section-row-gap 提供，
 * 不再画分割线。 */
.pipeline__row {
    display: flex;
    min-width: 0;
    flex-direction: column;
    gap: var(--px-space-4);
}

.pipeline__head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--px-space-8);
}

.pipeline__label {
    min-width: 0;
    flex: 1 1 120px;
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-14);
    font-weight: var(--px-font-weight-medium);
}

.pipeline__badge {
    flex: 0 0 auto;
    padding: 0 var(--px-space-8);
    border-radius: var(--px-radius-20);
    background: var(--px-color-bg-2);
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    line-height: 20px;
}

.pipeline__badge--active {
    background: color-mix(in srgb, var(--px-color-brand) 12%, transparent);
    color: var(--px-color-brand);
}

.pipeline__badge--paused {
    background: color-mix(in srgb, var(--px-color-warning) 12%, transparent);
    color: var(--px-color-warning-fg);
}

.pipeline__badge--done {
    background: color-mix(in srgb, var(--px-color-success) 12%, transparent);
    color: var(--px-color-success-fg);
}

.pipeline__badge--error {
    background: color-mix(in srgb, var(--px-color-danger) 12%, transparent);
    color: var(--px-color-danger-fg);
}

.pipeline__counts {
    flex: 0 0 auto;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    font-variant-numeric: tabular-nums;
}

.pipeline__device {
    margin: 0;
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    font-variant-numeric: tabular-nums;
    line-height: var(--px-line-height-normal);
}

.pipeline__hint {
    margin: 0;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-normal);
    text-wrap: pretty;
}

.pipeline__actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--px-space-8);
}

.pipeline__empty {
    margin: 0;
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-relaxed);
}

.pipeline__error {
    margin: 0;
    color: var(--px-color-danger-fg);
    font-size: var(--px-font-size-12);
}

.pipeline__notice {
    margin: 0;
    color: var(--px-color-success-fg);
    font-size: var(--px-font-size-12);
}
</style>
