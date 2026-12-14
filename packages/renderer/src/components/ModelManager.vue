<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref, watch } from 'vue'
import type { EngineEvent, ModelList, ModelStatus } from '@picturex/contracts'
import { PxButton, PxDialog, PxEmpty, PxIcon, PxIconButton, PxStatePanel } from '@xeonsky/app-ui'
import { cancelTask, deleteModel, downloadModel, listModels, listTasks } from '../lib/engine'
import { formatBytes } from '../lib/format'
import { t } from '../lib/i18n'
import { describeIpcError } from '../lib/ipc-error'

const props = defineProps<{
    /** Engine ready. */
    ready: boolean
}>()

/** Download progress of a single model. */
interface ModelProgress {
    /** Received bytes */
    received: number
    /** Total bytes; 0 means unknown */
    total: number
    /** Instant speed in bytes per second */
    speed: number
    /** Last sample timestamp */
    sampledAt: number
    /** Bytes at the last sample */
    sampledBytes: number
}

const models = ref<ModelList>({ root: '', items: [] })
const loading = ref(true)
const error = ref<string | null>(null)
const loaded = ref(false)
const busy = reactive(new Set<string>())
const failed = reactive(new Set<string>())
const progress = reactive<Record<string, ModelProgress>>({})
const taskToModel = new Map<string, string>()
const modelTask = new Map<string, string>()
const deleteTarget = ref<ModelStatus | null>(null)
const deleting = ref(false)
let unsubscribe: (() => void) | undefined

/** Number of models currently downloading. */
const downloading = computed(() => Object.keys(progress).length)

/**
 * Compute the progress percentage.
 *
 * @param item Progress entry
 * @returns Percentage 0-100, or null when the total is unknown
 */
function percent(item: ModelProgress): number | null {
    return item.total > 0 ? Math.min(100, (item.received / item.total) * 100) : null
}

/**
 * Read the model size label.
 *
 * @param model Model status
 * @returns Size text, or an empty string when every size is unknown
 */
function modelSize(model: ModelStatus): string {
    const total = model.files.reduce((sum, file) => sum + file.size, 0)
    return total > 0 ? formatBytes(total) : ''
}

/**
 * Purpose label for a model.
 *
 * @param model Model status
 * @returns Localized purpose text
 */
function purposeOf(model: ModelStatus): string {
    if (model.kind === 'zero-shot') {
        return t('models.purpose.zeroShot')
    }
    if (model.kind === 'generative') {
        return t('models.purpose.generative')
    }
    return model.name
}

/**
 * Load the model list.
 *
 * @param silent Refresh without switching to the loading state
 * @returns Nothing
 */
async function load(silent = false): Promise<void> {
    if (!silent) {
        loading.value = true
        error.value = null
    }
    try {
        models.value = await listModels()
        loaded.value = true
        if (silent) {
            error.value = null
        }
    } catch (caught) {
        error.value = describeIpcError(caught, t('common.error'))
    } finally {
        loading.value = false
    }
}

/**
 * Handle task events and update progress and speed.
 *
 * @param event Engine event
 * @returns Nothing
 */
function onEngineEvent(event: EngineEvent): void {
    if (event.type === 'task.progress') {
        const modelId = taskToModel.get(event.taskId)
        if (!modelId) {
            return
        }
        const now = performance.now()
        const previous = progress[modelId]
        const speed =
            previous && now > previous.sampledAt
                ? Math.max(
                      0,
                      ((event.completed - previous.sampledBytes) * 1000) /
                          (now - previous.sampledAt),
                  )
                : 0
        progress[modelId] = {
            received: event.completed,
            total: event.total,
            speed,
            sampledAt: now,
            sampledBytes: event.completed,
        }
        return
    }
    if (event.type === 'task.status') {
        const modelId = taskToModel.get(event.taskId)
        if (!modelId) {
            return
        }
        if (
            event.status === 'completed' ||
            event.status === 'failed' ||
            event.status === 'cancelled'
        ) {
            taskToModel.delete(event.taskId)
            modelTask.delete(modelId)
            delete progress[modelId]
            busy.delete(modelId)
            if (event.status === 'failed') {
                failed.add(modelId)
            }
            void load(true)
        }
    }
}

/**
 * Download every missing file of a model.
 *
 * @param model Model status
 * @returns Nothing
 */
async function downloadItem(model: ModelStatus): Promise<void> {
    if (busy.has(model.id)) {
        return
    }
    busy.add(model.id)
    failed.delete(model.id)
    const now = performance.now()
    progress[model.id] = {
        received: 0,
        total: model.files.reduce((sum, file) => sum + file.size, 0),
        speed: 0,
        sampledAt: now,
        sampledBytes: 0,
    }
    try {
        const { taskId } = await downloadModel(model.id)
        taskToModel.set(taskId, model.id)
    } catch {
        failed.add(model.id)
        busy.delete(model.id)
        delete progress[model.id]
    }
}

/**
 * Delete model files.
 *
 * @param model Model status
 * @returns Nothing
 */
async function removeItem(model: ModelStatus): Promise<void> {
    if (busy.has(model.id)) {
        return
    }
    busy.add(model.id)
    failed.delete(model.id)
    try {
        models.value = await deleteModel(model.id)
    } catch {
        failed.add(model.id)
    } finally {
        busy.delete(model.id)
    }
}

/**
 * Ask for confirmation before deleting model files.
 *
 * @param model Model status
 * @returns Nothing
 */
function requestRemove(model: ModelStatus): void {
    if (busy.has(model.id)) {
        return
    }
    deleteTarget.value = model
}

/** Confirm and delete the pending model files. */
async function confirmRemove(): Promise<void> {
    const target = deleteTarget.value
    if (!target || deleting.value) {
        return
    }
    deleting.value = true
    try {
        await removeItem(target)
    } finally {
        deleting.value = false
        deleteTarget.value = null
    }
}

/**
 * Cancel the running download of a model.
 *
 * @param model Model status
 * @returns Nothing
 */
async function cancelItem(model: ModelStatus): Promise<void> {
    const taskId = modelTask.get(model.id)
    if (!taskId) {
        return
    }
    try {
        await cancelTask(taskId)
    } catch {
        // 点击与请求之间任务可能已经结束：只清理本地状态，不当成错误。
        taskToModel.delete(taskId)
        modelTask.delete(model.id)
        delete progress[model.id]
        busy.delete(model.id)
    }
}

/**
 * Adopt downloads that were already running before this panel mounted.
 *
 * @returns Nothing
 */
async function adoptRunning(): Promise<void> {
    try {
        const page = await listTasks()
        for (const task of page.items) {
            if (task.type !== 'model-download' || taskToModel.has(task.id)) {
                continue
            }
            if (
                task.status !== 'running' &&
                task.status !== 'pending' &&
                task.status !== 'paused'
            ) {
                continue
            }
            const payload = task.payload as { modelId?: unknown } | null
            const modelId = payload?.modelId
            if (typeof modelId !== 'string' || modelTask.has(modelId)) {
                continue
            }
            const now = performance.now()
            taskToModel.set(task.id, modelId)
            modelTask.set(modelId, task.id)
            busy.add(modelId)
            failed.delete(modelId)
            progress[modelId] = {
                received: task.progress,
                total: task.total,
                speed: 0,
                sampledAt: now,
                sampledBytes: task.progress,
            }
        }
    } catch {
        // 任务列表缺失只影响进度显示，不影响已安装状态。
    }
}

watch(
    () => props.ready,
    (ready) => {
        if (ready && !loaded.value) {
            void load().then(() => adoptRunning())
        }
    },
    { immediate: true },
)

unsubscribe = window.picturex.engine.onEvent(onEngineEvent)
onBeforeUnmount(() => {
    unsubscribe?.()
})
</script>

<template>
    <section class="models px-panel">
        <header class="models__header">
            <h2 class="models__title">{{ t('models.title') }}</h2>
            <span v-if="downloading > 0" class="models__summary" role="status">
                {{ t('models.downloadingCount', { count: downloading }) }}
            </span>
        </header>

        <PxStatePanel
            v-if="error"
            :retry-text="t('common.retry')"
            tone="error"
            :title="t('common.error')"
            :message="error"
            @retry="load()"
        />
        <PxStatePanel v-else-if="loading" tone="loading" :title="t('common.loading')" />
        <PxEmpty v-else-if="models.items.length === 0" :description="t('models.empty')" />

        <ul v-else class="models__list">
            <li v-for="model in models.items" :key="model.id" class="model-card">
                <div class="model-card__row">
                    <div class="model-card__meta">
                        <span class="model-card__name">{{ purposeOf(model) }}</span>
                        <span v-if="modelSize(model)" class="model-card__detail">
                            {{ t('models.size', { size: modelSize(model) }) }}
                        </span>
                    </div>

                    <div class="model-card__state">
                        <span
                            class="model-card__badge"
                            :class="
                                model.installed
                                    ? 'model-card__badge--ok'
                                    : 'model-card__badge--missing'
                            "
                        >
                            {{ model.installed ? t('models.installed') : t('models.missing') }}
                        </span>
                        <PxIconButton
                            v-if="progress[model.id]"
                            size="small"
                            :label="t('models.cancel')"
                            @click="cancelItem(model)"
                        >
                            <PxIcon name="close" :size="16" />
                        </PxIconButton>
                        <PxButton
                            v-else-if="!model.installed"
                            size="small"
                            type="primary"
                            :loading="busy.has(model.id)"
                            :disabled="busy.has(model.id)"
                            @click="downloadItem(model)"
                        >
                            {{ t('models.download') }}
                        </PxButton>
                        <PxIconButton
                            v-else
                            size="small"
                            :label="t('models.remove')"
                            :disabled="busy.has(model.id)"
                            @click="requestRemove(model)"
                        >
                            <PxIcon name="trash" :size="16" />
                        </PxIconButton>
                    </div>
                </div>

                <div v-if="progress[model.id]" class="model-card__progress">
                    <div class="progress-track">
                        <div
                            class="progress-track__fill"
                            :class="{
                                'progress-track__fill--indeterminate':
                                    percent(progress[model.id]!) === null,
                            }"
                            :style="{
                                width:
                                    percent(progress[model.id]!) === null
                                        ? '35%'
                                        : `${percent(progress[model.id]!)}%`,
                            }"
                        />
                    </div>
                    <div class="progress-meta">
                        <span>{{ formatBytes(progress[model.id]!.received) }}</span>
                        <span v-if="percent(progress[model.id]!) !== null">
                            {{ percent(progress[model.id]!)!.toFixed(0) }}%
                        </span>
                        <span>
                            {{
                                t('models.speed', {
                                    speed: `${formatBytes(progress[model.id]!.speed)}/s`,
                                })
                            }}
                        </span>
                    </div>
                </div>

                <p v-if="failed.has(model.id)" class="model-card__error" role="alert">
                    {{ t('models.failed') }}
                </p>
            </li>
        </ul>

        <PxDialog
            :open="deleteTarget !== null"
            :title="t('models.remove')"
            :ok-text="t('common.confirm')"
            :cancel-text="t('common.cancel')"
            :confirm-loading="deleting"
            @confirm="confirmRemove"
            @cancel="deleteTarget = null"
        >
            <p class="model-card__detail">{{ t('models.removeConfirm') }}</p>
        </PxDialog>
    </section>
</template>

<style scoped>
.models {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-12);
}

.models__header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--px-space-8);
}

.models__title {
    margin: 0;
    font-size: var(--px-font-size-16);
    font-weight: 500;
}

.models__summary {
    color: var(--px-color-brand);
    font-size: var(--px-font-size-12);
}

.models__root {
    margin: 0;
    overflow: hidden;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.models__list {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-8);
    margin: 0;
    padding: 0;
    list-style: none;
}

.model-card {
    display: flex;
    min-width: 0;
    flex-direction: column;
    gap: var(--px-space-8);
    padding: var(--px-space-12);
    border: 1px solid var(--px-color-border-strong);
    border-radius: var(--px-radius-16);
    background: var(--px-color-bg-1);
}

.model-card__row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--px-space-8) var(--px-space-12);
}

.model-card__meta {
    display: flex;
    min-width: 0;
    flex-direction: column;
    gap: var(--px-space-2);
}

.model-card__name {
    font-size: var(--px-font-size-14);
    font-weight: 500;
}

.model-card__detail {
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
}

.model-card__state {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--px-space-8);
}

.model-card__badge {
    font-size: var(--px-font-size-12);
}

.model-card__badge--ok {
    color: var(--px-color-success-fg);
}

.model-card__badge--missing {
    color: var(--px-color-text-3);
}

.model-card__progress {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-4);
}

.progress-track {
    height: 4px;
    overflow: hidden;
    border-radius: var(--px-radius-full);
    background: var(--px-color-bg-2);
}

.progress-track__fill {
    height: 100%;
    border-radius: inherit;
    background: var(--px-color-brand);
    transition: width var(--px-motion-fast) var(--px-ease-standard);
}

.progress-track__fill--indeterminate {
    opacity: 0.45;
    animation: progress-slide 1.2s ease-in-out infinite;
}

@keyframes progress-slide {
    0% {
        transform: translateX(-40%);
    }

    100% {
        transform: translateX(320%);
    }
}

.progress-meta {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    gap: var(--px-space-8);
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
}

.model-card__error {
    margin: 0;
    color: var(--px-color-danger-fg);
    font-size: var(--px-font-size-12);
}

@media (prefers-reduced-motion: reduce) {
    .progress-track__fill--indeterminate {
        animation: none;
    }
}
</style>
