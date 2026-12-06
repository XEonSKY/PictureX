<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import type { Settings, SystemDiagnostics, TaskStatus } from '@picturex/contracts'
import { PxButton, PxIcon, PxIconButton } from '@picturex/ui'
import LogViewerDialog from '../LogViewerDialog.vue'
import { getDiagnostics } from '../../lib/engine'
import { formatBytes } from '../../lib/format'
import { describeIpcError } from '../../lib/ipc-error'
import { t } from '../../lib/i18n'
import SettingsSection from './SettingsSection.vue'

/** 组件属性。 */
const props = withDefaults(
    defineProps<{
        /** 引擎是否就绪；未就绪时只展示占位说明。 */
        ready?: boolean
        /** 设置草稿，供日志查看器调整日志级别与保留天数。 */
        settings?: Settings | null
    }>(),
    { ready: true, settings: null },
)

/** 组件事件：日志设置补丁回传给设置页草稿。 */
const emit = defineEmits<{
    /** 设置字段补丁 */
    change: [patch: Partial<Settings>]
}>()

/** 任务分布的展示顺序，与任务中心的状态筛选保持一致。 */
const taskStatuses: readonly TaskStatus[] = [
    'pending',
    'running',
    'paused',
    'completed',
    'failed',
    'cancelled',
    'interrupted',
]

/** 最近一次读取到的诊断快照。 */
const diagnostics = ref<SystemDiagnostics | null>(null)

/** 是否正在读取。 */
const loading = ref(false)

/** 读取失败的说明。 */
const error = ref<string | null>(null)

/** 请求序号：连续刷新时用它丢弃过期响应。 */
let loadId = 0

/** 引擎日志查看器是否打开。 */
const logsOpen = ref(false)

/**
 * 把毫秒时长格式化为紧凑文本。
 *
 * 只使用 d/h/m/s 缩写，避免为时长再单独维护一套本地化文案；
 * 引擎刚启动时给出秒级结果，不会出现「0 分钟」这种没有信息量的输出。
 *
 * @param milliseconds 运行毫秒数
 * @returns 例如 2d 3h / 5h 12m / 41s
 */
function formatDuration(milliseconds: number): string {
    const totalSeconds = Math.max(0, Math.floor(milliseconds / 1000))
    const days = Math.floor(totalSeconds / 86400)
    const hours = Math.floor((totalSeconds % 86400) / 3600)
    const minutes = Math.floor((totalSeconds % 3600) / 60)
    const seconds = totalSeconds % 60
    if (days > 0) {
        return `${String(days)}d ${String(hours)}h`
    }
    if (hours > 0) {
        return `${String(hours)}h ${String(minutes)}m`
    }
    if (minutes > 0) {
        return `${String(minutes)}m ${String(seconds)}s`
    }
    return `${String(seconds)}s`
}

/** 已运行时长文案。 */
const uptimeText = computed<string>(() => {
    const snapshot = diagnostics.value
    if (!snapshot) {
        return '—'
    }
    return t('diagnostics.uptime', { duration: formatDuration(snapshot.uptimeMs) })
})

/** 任务分布：状态名与数量，按固定顺序展示。 */
const taskBreakdown = computed<{ status: TaskStatus; label: string; count: number }[]>(() => {
    const counts = diagnostics.value?.tasks
    return taskStatuses.map((status) => ({
        status,
        label: t(`tasks.status.${status}`),
        count: counts ? counts[status] : 0,
    }))
})

/** 最新日志文案：没有日志文件时只显示占位符。 */
const latestLogText = computed<string>(() => {
    const logs = diagnostics.value?.logs
    if (!logs || logs.latestFile === null) {
        return '—'
    }
    return t('diagnostics.logLatest', {
        file: logs.latestFile,
        size: formatBytes(logs.latestBytes),
    })
})

/** 读取诊断快照。 */
async function load(): Promise<void> {
    if (!props.ready) {
        diagnostics.value = null
        loading.value = false
        return
    }
    const current = ++loadId
    loading.value = true
    error.value = null
    try {
        const snapshot = await getDiagnostics()
        if (current !== loadId) {
            return
        }
        diagnostics.value = snapshot
    } catch (caught) {
        if (current !== loadId) {
            return
        }
        diagnostics.value = null
        error.value = describeIpcError(caught, t('common.error'))
    } finally {
        if (current === loadId) {
            loading.value = false
        }
    }
}

watch(
    () => props.ready,
    (ready) => {
        if (ready) {
            void load()
        }
    },
)

onMounted(() => {
    void load()
})
</script>

<template>
    <SettingsSection :title="t('diagnostics.title')" :hint="t('diagnostics.hint')" wide>
        <p v-if="!props.ready" class="diag__empty" role="status">
            {{ t('diagnostics.unavailable') }}
        </p>

        <template v-else>
            <div class="diag__actions">
                <p v-if="diagnostics" class="diag__uptime">{{ uptimeText }}</p>
                <PxIconButton :label="t('diagnostics.refresh')" :loading="loading" @click="load">
                    <PxIcon name="refresh" :size="16" />
                </PxIconButton>
            </div>

            <p v-if="error" class="diag__error" role="alert">{{ error }}</p>

            <dl v-else-if="diagnostics" class="diag__list">
                <div class="diag__row">
                    <dt class="diag__label">{{ t('diagnostics.dbSize') }}</dt>
                    <dd class="diag__value">{{ formatBytes(diagnostics.dbBytes) }}</dd>
                </div>
                <div class="diag__row">
                    <dt class="diag__label">{{ t('diagnostics.thumbRows') }}</dt>
                    <dd class="diag__value">{{ diagnostics.thumb.rows }}</dd>
                </div>
                <div class="diag__row">
                    <dt class="diag__label">{{ t('diagnostics.thumbPack') }}</dt>
                    <dd class="diag__value">{{ formatBytes(diagnostics.thumb.packBytes) }}</dd>
                </div>
                <div class="diag__row">
                    <dt class="diag__label">{{ t('diagnostics.thumbFailed') }}</dt>
                    <dd
                        class="diag__value"
                        :class="{ 'diag__value--warn': diagnostics.thumb.failed > 0 }"
                    >
                        {{ diagnostics.thumb.failed }}
                    </dd>
                </div>
                <div class="diag__row">
                    <dt class="diag__label">
                        {{ t('diagnostics.vectors', { albums: diagnostics.vectors.albums }) }}
                    </dt>
                    <dd class="diag__value">{{ diagnostics.vectors.rows }}</dd>
                </div>
                <div class="diag__row">
                    <dt class="diag__label">{{ t('diagnostics.logs') }}</dt>
                    <dd class="diag__value">
                        <span class="diag__log">{{ latestLogText }}</span>
                        <PxButton size="small" @click="logsOpen = true">
                            <PxIcon name="list" :size="14" />
                            {{ t('logs.open') }}
                        </PxButton>
                        <code class="diag__path px-selectable">{{ diagnostics.logs.dir }}</code>
                    </dd>
                </div>
                <div class="diag__row">
                    <dt class="diag__label">{{ t('diagnostics.tasks') }}</dt>
                    <dd class="diag__value">
                        <span class="diag__tasks">
                            <span
                                v-for="item in taskBreakdown"
                                :key="item.status"
                                class="diag__task"
                                :class="{ 'diag__task--idle': item.count === 0 }"
                            >
                                <span class="diag__task-label">{{ item.label }}</span>
                                <span class="diag__task-count">{{ item.count }}</span>
                            </span>
                        </span>
                    </dd>
                </div>
            </dl>
        </template>

        <LogViewerDialog
            :open="logsOpen"
            :settings="props.settings"
            @close="logsOpen = false"
            @change="emit('change', $event)"
        />
    </SettingsSection>
</template>

<style scoped>
.diag__empty {
    margin: 0;
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-relaxed);
}

.diag__actions {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--px-space-8);
    margin-block-end: var(--px-space-8);
}

.diag__uptime {
    margin: 0;
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    font-variant-numeric: tabular-nums;
}

.diag__list {
    display: flex;
    margin: 0;
    flex-direction: column;
    gap: var(--px-space-8);
}

.diag__row {
    display: grid;
    min-width: 0;
    grid-template-columns: minmax(96px, 160px) minmax(0, 1fr);
    gap: var(--px-space-12);
    align-items: baseline;
}

.diag__label {
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-normal);
}

.diag__value {
    display: flex;
    min-width: 0;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--px-space-4) var(--px-space-8);
    margin: 0;
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-14);
    font-variant-numeric: tabular-nums;
    overflow-wrap: anywhere;
}

/* 失败数为 0 时保持中性色，只有真的存在失败才提示风险。 */
.diag__value--warn {
    color: var(--px-color-warning-fg);
}

.diag__log {
    min-width: 0;
}

.diag__path {
    padding: var(--px-space-2) var(--px-space-4);
    border-radius: var(--px-radius-4);
    background: var(--px-color-bg-2);
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    overflow-wrap: anywhere;
    word-break: break-word;
}

.diag__tasks {
    display: flex;
    flex-wrap: wrap;
    gap: var(--px-space-4);
}

/* 任务分布用轻量标签呈现，零值降低对比度而不隐藏，便于确认「确实没有」。 */
.diag__task {
    display: inline-flex;
    align-items: center;
    gap: var(--px-space-4);
    padding: 0 var(--px-space-8);
    border-radius: var(--px-radius-8);
    background: var(--px-color-bg-2);
    font-size: var(--px-font-size-12);
    line-height: 20px;
}

.diag__task--idle {
    color: var(--px-color-text-3);
}

.diag__task-label {
    color: inherit;
    font-size: var(--px-font-size-12);
}

.diag__task-count {
    color: var(--px-color-text-1);
    font-variant-numeric: tabular-nums;
}

.diag__task--idle .diag__task-count {
    color: var(--px-color-text-3);
}

.diag__error {
    margin: 0;
    color: var(--px-color-danger-fg);
    font-size: var(--px-font-size-12);
}

@media (max-width: 599px) {
    .diag__row {
        grid-template-columns: minmax(0, 1fr);
        gap: var(--px-space-2);
    }
}
</style>
