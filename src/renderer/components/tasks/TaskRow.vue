<script setup lang="ts">
import { computed, ref } from 'vue'
import type { TaskSummary } from '../../contracts'
import PxCheckbox from '../../design-system/components/PxCheckbox.vue'
import PxIcon from '../../design-system/components/PxIcon.vue'
import PxIconButton from '../../design-system/components/PxIconButton.vue'
import { t } from '../../util/i18n'
import {
    taskDetailsText,
    taskErrorMessage,
    taskPercent,
    taskProgressText,
    taskResultText,
    taskTypeLabel,
} from './task-format'

/** 任务行属性。 */
const props = defineProps<{
    /** 任务摘要。 */
    task: TaskSummary
    /** 该任务是否有进行中的操作。 */
    busy: boolean
    /** 是否处于批量管理模式。 */
    selectable: boolean
    /** 批量模式下是否已勾选。 */
    selected: boolean
}>()

const emit = defineEmits<{
    /** 开始或续跑。 */
    start: [task: TaskSummary]
    /** 暂停。 */
    pause: [task: TaskSummary]
    /** 继续。 */
    resume: [task: TaskSummary]
    /** 停止。 */
    stop: [task: TaskSummary]
    /** 重试。 */
    retry: [task: TaskSummary]
    /** 删除记录。 */
    remove: [task: TaskSummary]
    /** 切换勾选。 */
    toggle: [task: TaskSummary, checked: boolean]
}>()

/** 详情与错误全文是否展开。 */
const expanded = ref(false)

/** 类型名。 */
const typeLabel = computed(() => taskTypeLabel(props.task.type))

/** 状态文案。 */
const statusLabel = computed(() => t(`tasks.status.${props.task.status}`))

/** 进度百分比。 */
const percent = computed(() => taskPercent(props.task))

/** 进度数字文案。 */
const progressText = computed(() => taskProgressText(props.task))

/** 导入结果摘要：入库、重复与失败。 */
const resultText = computed(() => taskResultText(props.task))

/** 错误摘要。 */
const errorSummary = computed(() => taskErrorMessage(props.task))

/** 详情全文。 */
const details = computed(() => taskDetailsText(props.task))

/** 是否展示进度条：有总量或仍在运行的任务才画条。 */
const showProgress = computed(() => props.task.total > 0 || props.task.status === 'running')

/** 是否可以开始或续跑。 */
const startable = computed(
    () => props.task.status === 'pending' || props.task.status === 'interrupted',
)

/** 是否可以暂停。 */
const pausable = computed(() => props.task.status === 'running')

/** 是否可以继续。 */
const resumable = computed(() => props.task.status === 'paused')

/** 是否可以停止。 */
const stoppable = computed(
    () =>
        props.task.status === 'pending' ||
        props.task.status === 'running' ||
        props.task.status === 'paused',
)

/** 是否可以重试。 */
const retryable = computed(
    () => props.task.status === 'failed' || props.task.status === 'cancelled',
)
</script>

<template>
    <li class="task-row" :class="[`task-row--${props.task.status}`]">
        <div class="task-row__main">
            <PxCheckbox
                v-if="props.selectable"
                class="task-row__check"
                :model-value="props.selected"
                :aria-label="typeLabel"
                @update:model-value="(checked: boolean) => emit('toggle', props.task, checked)"
            />
            <span class="task-row__indicator" aria-hidden="true" />
            <div class="task-row__body">
                <div class="task-row__head">
                    <span class="task-row__type" :title="typeLabel">{{ typeLabel }}</span>
                    <span class="task-row__status">{{ statusLabel }}</span>
                    <span class="task-row__percent">{{ percent }}%</span>
                </div>
                <div v-if="showProgress" class="task-row__track" aria-hidden="true">
                    <span class="task-row__bar" :style="{ width: `${percent}%` }" />
                </div>
                <div class="task-row__meta">
                    <span class="task-row__counts">{{ progressText }}</span>
                    <span
                        v-if="props.task.current"
                        class="task-row__current"
                        :title="props.task.current"
                    >
                        {{ props.task.current }}
                    </span>
                </div>
                <p v-if="resultText" class="task-row__result">{{ resultText }}</p>
                <div v-if="errorSummary" class="task-row__error-line">
                    <PxIcon class="task-row__error-icon" name="warning" :size="12" />
                    <span class="task-row__error">{{ errorSummary }}</span>
                    <button
                        type="button"
                        class="task-row__toggle"
                        :aria-expanded="expanded"
                        @click="expanded = !expanded"
                    >
                        {{ expanded ? t('tasks.errorCollapse') : t('tasks.errorExpand') }}
                    </button>
                </div>
                <pre v-if="expanded" class="task-row__detail">{{ details }}</pre>
            </div>
            <div class="task-row__actions">
                <PxIconButton
                    v-if="startable"
                    size="small"
                    :label="t('tasks.start')"
                    :loading="props.busy"
                    @click="emit('start', props.task)"
                >
                    <PxIcon name="play" :size="16" />
                </PxIconButton>
                <PxIconButton
                    v-if="pausable"
                    size="small"
                    :label="t('tasks.pause')"
                    :loading="props.busy"
                    @click="emit('pause', props.task)"
                >
                    <PxIcon name="pause" :size="16" />
                </PxIconButton>
                <PxIconButton
                    v-if="resumable"
                    size="small"
                    :label="t('tasks.resume')"
                    :loading="props.busy"
                    @click="emit('resume', props.task)"
                >
                    <PxIcon name="play" :size="16" />
                </PxIconButton>
                <PxIconButton
                    v-if="retryable"
                    size="small"
                    :label="t('tasks.retry')"
                    :loading="props.busy"
                    @click="emit('retry', props.task)"
                >
                    <PxIcon name="refresh" :size="16" />
                </PxIconButton>
                <PxIconButton
                    v-if="stoppable"
                    size="small"
                    :label="t('tasks.stop')"
                    @click="emit('stop', props.task)"
                >
                    <PxIcon name="stop" :size="16" />
                </PxIconButton>
                <PxIconButton
                    size="small"
                    type="text"
                    :label="t('tasks.viewDetails')"
                    @click="expanded = !expanded"
                >
                    <PxIcon name="more" :size="16" />
                </PxIconButton>
                <PxIconButton
                    size="small"
                    type="text"
                    danger
                    :label="t('tasks.delete')"
                    :loading="props.busy"
                    @click="emit('remove', props.task)"
                >
                    <PxIcon name="trash" :size="16" />
                </PxIconButton>
            </div>
        </div>
    </li>
</template>

<style scoped>
.task-row {
    padding: var(--px-space-8) var(--px-space-12);
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-12);
    background: var(--px-color-bg-1);
    list-style: none;
    transition:
        border-color var(--px-motion-fast) var(--px-ease-standard),
        background var(--px-motion-fast) var(--px-ease-standard);
}

.task-row:hover {
    border-color: var(--px-color-border);
}

.task-row--failed,
.task-row--interrupted {
    border-color: color-mix(in srgb, var(--px-color-danger) 32%, var(--px-color-border-subtle));
}

.task-row__main {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-start;
    gap: var(--px-space-8);
}

.task-row__check {
    display: flex;
    flex: 0 0 auto;
    align-items: center;
    min-height: var(--px-control-h-sm);
}

/* 状态指示点：运行中脉冲，暂停为空心环，其余为实心圆。 */
.task-row__indicator {
    width: 8px;
    height: 8px;
    flex: 0 0 auto;
    margin-top: 11px;
    border-radius: 50%;
    background: var(--px-color-text-4);
}

.task-row--running .task-row__indicator {
    background: var(--px-color-brand);
    box-shadow: 0 0 0 0 color-mix(in srgb, var(--px-color-brand) 45%, transparent);
    animation: task-pulse 1.6s var(--px-ease-standard) infinite;
}

.task-row--pending .task-row__indicator {
    background: var(--px-color-text-3);
}

.task-row--paused .task-row__indicator {
    border: 2px solid var(--px-color-warning);
    background: transparent;
}

.task-row--completed .task-row__indicator {
    background: var(--px-color-success);
}

.task-row--failed .task-row__indicator,
.task-row--interrupted .task-row__indicator {
    background: var(--px-color-danger);
}

.task-row--cancelled .task-row__indicator {
    background: var(--px-color-text-4);
}

@keyframes task-pulse {
    0% {
        box-shadow: 0 0 0 0 color-mix(in srgb, var(--px-color-brand) 45%, transparent);
    }

    70% {
        box-shadow: 0 0 0 6px transparent;
    }

    100% {
        box-shadow: 0 0 0 0 transparent;
    }
}

.task-row__body {
    display: flex;
    flex: 1 1 160px;
    min-width: 0;
    flex-direction: column;
    gap: var(--px-space-4);
}

.task-row__head {
    display: flex;
    align-items: center;
    gap: var(--px-space-8);
    min-width: 0;
}

.task-row__type {
    overflow: hidden;
    flex: 0 1 auto;
    font-size: var(--px-font-size-14);
    line-height: 20px;
    font-weight: var(--px-font-weight-medium);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.task-row__status {
    flex: 0 0 auto;
    padding: 0 var(--px-space-4);
    border-radius: var(--px-radius-4);
    background: var(--px-color-bg-2);
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: 18px;
    white-space: nowrap;
}

.task-row--running .task-row__status {
    color: var(--px-color-brand);
}

.task-row--paused .task-row__status {
    color: var(--px-color-warning-fg);
}

.task-row--completed .task-row__status {
    color: var(--px-color-success-fg);
}

.task-row--failed .task-row__status,
.task-row--interrupted .task-row__status {
    color: var(--px-color-danger-fg);
}

.task-row__percent {
    margin-inline-start: auto;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: 18px;
    font-variant-numeric: tabular-nums;
}

.task-row__track {
    height: 4px;
    overflow: hidden;
    border-radius: var(--px-radius-4);
    background: var(--px-color-bg-2);
}

.task-row__bar {
    display: block;
    height: 100%;
    border-radius: var(--px-radius-4);
    background: var(--px-color-brand);
    transition: width var(--px-motion-base) var(--px-ease-standard);
}

.task-row--completed .task-row__bar {
    background: var(--px-color-success);
}

.task-row--failed .task-row__bar,
.task-row--interrupted .task-row__bar {
    background: var(--px-color-danger);
}

.task-row__meta {
    display: flex;
    align-items: center;
    gap: var(--px-space-8);
    min-width: 0;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

.task-row__counts {
    flex: 0 0 auto;
    font-variant-numeric: tabular-nums;
}

.task-row__result {
    margin: 0;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    font-variant-numeric: tabular-nums;
    line-height: 18px;
}

.task-row__current {
    overflow: hidden;
    flex: 1;
    min-width: 0;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.task-row__error-line {
    display: flex;
    align-items: center;
    gap: var(--px-space-4);
    color: var(--px-color-danger-fg);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

.task-row__error-icon {
    flex: 0 0 auto;
}

.task-row__error {
    overflow: hidden;
    flex: 1;
    min-width: 0;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.task-row__toggle {
    flex: 0 0 auto;
    padding: 0 var(--px-space-4);
    border: 0;
    border-radius: var(--px-radius-4);
    background: transparent;
    color: var(--px-color-text-3);
    cursor: pointer;
    font: inherit;
}

.task-row__toggle:hover {
    color: var(--px-color-text-1);
    text-decoration: underline;
}

.task-row__toggle:focus-visible {
    outline: 2px solid var(--px-color-brand);
    outline-offset: 1px;
}

.task-row__detail {
    max-height: 220px;
    margin: 0;
    overflow: auto;
    padding: var(--px-space-8);
    border-radius: var(--px-radius-8);
    background: var(--px-color-bg-3);
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    line-height: 18px;
    white-space: pre-wrap;
    word-break: break-all;
}

.task-row__actions {
    display: flex;
    flex: 0 0 auto;
    flex-wrap: wrap;
    align-items: center;
    justify-content: flex-end;
    gap: var(--px-space-2);
    max-width: 100%;
    margin-inline-start: auto;
}

.task-row__actions :deep(.ant-btn) {
    width: var(--px-control-h-sm);
    padding-inline: 0;
}

/* 性能模式关掉脉冲，只保留静态圆点。 */
html[data-visuals='performance'] .task-row--running .task-row__indicator {
    animation: none;
}

/* 减少动态偏好下同样关掉脉冲。 */
@media (prefers-reduced-motion: reduce) {
    .task-row--running .task-row__indicator {
        animation: none;
    }
}

@media (min-width: 600px) {
    .task-row {
        padding: var(--px-space-8) var(--px-space-16);
    }

    .task-row__main {
        gap: var(--px-space-12);
    }

    .task-row__actions {
        flex-wrap: nowrap;
    }
}
</style>
