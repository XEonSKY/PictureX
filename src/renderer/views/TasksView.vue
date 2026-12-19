<script setup lang="ts">
import { APP_EVENTS } from '../util/app-events'
import { computed, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, watch } from 'vue'
import type { TaskStatus, TaskSummary, TaskTerminalStatus } from '../contracts'
import {
    PxButton,
    PxCheckbox,
    PxDialog,
    PxIcon,
    PxPageHeader,
    PxSelect,
    PxStatePanel,
    PxSwitch,
} from '../design-system'
import {
    cancelTask,
    clearTasks,
    deleteTask,
    listAlbums,
    listTasks,
    pauseTask,
    resumeTask,
    retryTask,
    startTask,
} from '../util/engine'
import { t } from '../util/i18n'
import { requestView } from '../util/navigation'
import TaskGroupHeader from '../components/tasks/TaskGroupHeader.vue'
import TaskList from '../components/tasks/TaskList.vue'
import {
    abnormalStatuses,
    activeStatuses,
    completedGroupStatuses,
    groupOf,
    taskTypeLabel,
    type TaskGroupKey,
} from '../components/tasks/task-format'
import { describeIpcError } from '../util/ipc-error'
import { resetScrollTop, useNavHome } from '../util/use-nav-home'

/** 任务列表整页滚动容器：侧栏回到任务首页时复位到顶部。 */
const pageRef = ref<HTMLElement | null>(null)

const tasks = ref<TaskSummary[]>([])
const loading = ref(true)
const error = ref<string | null>(null)
const busy = ref<Set<string>>(new Set())
const statusFilter = ref('')
const albumFilter = ref('')
const albumOptions = ref<{ label: string; value: string }[]>([])
const removeTarget = ref<TaskSummary | null>(null)
const removing = ref(false)

/** 是否只看进行中（排队 / 运行 / 已暂停）的任务。 */
const onlyActive = ref(false)

/** 类型筛选值，空字符串表示全部类型。 */
const typeFilter = ref('')

/**
 * 类型筛选下拉的选项。
 *
 * 选项来自当前已加载任务的 type 去重，避免为筛选项多打一次引擎请求；
 * 缺少对应文案时回退展示原始 type。
 */
const typeOptions = computed(() => {
    const seen: string[] = []
    for (const task of tasks.value) {
        if (!seen.includes(task.type)) {
            seen.push(task.type)
        }
    }
    return [
        { label: t('tasks.allTypes'), value: '' },
        ...seen.map((type) => ({ label: taskTypeLabel(type), value: type })),
    ]
})

/**
 * 应用「只看进行中」与「类型筛选」后的可见任务。
 *
 * 状态筛选与相册筛选走引擎查询，这两个筛选只收敛已取回的列表，
 * 因此无需额外请求就能与前者组合生效。
 */
const visibleTasks = computed(() =>
    tasks.value.filter((task) => {
        if (onlyActive.value && !activeStatuses.includes(task.status)) {
            return false
        }
        if (typeFilter.value !== '' && task.type !== typeFilter.value) {
            return false
        }
        return true
    }),
)

/** 是否处于批量管理模式。 */
const batchMode = ref(false)

/** 批量模式下已勾选的任务 id。 */
const selected = ref<Set<string>>(new Set())

/** 等待二次确认的清理动作：删除所选 / 清理已完成 / 清理异常结束。 */
const clearKind = ref<'selected' | 'completed' | 'abnormal' | null>(null)

/** 清理请求是否进行中。 */
const clearing = ref(false)

/** 清理成功后的内联提示。 */
const notice = ref<string | null>(null)

const statusValues: TaskStatus[] = [
    'pending',
    'running',
    'paused',
    'completed',
    'partial',
    'failed',
    'cancelled',
    'interrupted',
]

const statusOptions = computed(() => [
    { label: t('tasks.allStatus'), value: '' },
    ...statusValues.map((status) => ({ label: t(`tasks.status.${status}`), value: status })),
])

/** 每个分组标题的文案键，顺序即渲染顺序。 */
const groupOrder: readonly { key: TaskGroupKey; titleKey: string }[] = [
    { key: 'active', titleKey: 'tasks.group.active' },
    { key: 'completed', titleKey: 'tasks.group.completed' },
    { key: 'failed', titleKey: 'tasks.group.failed' },
]

/** 各分组的折叠状态；默认全部展开，折叠由用户自己决定。 */
const collapsed = ref<Record<TaskGroupKey, boolean>>({
    active: false,
    completed: false,
    failed: false,
})

/** 分组后的任务；没有任务的分组不渲染。 */
const groups = computed(() =>
    groupOrder
        .map((definition) => ({
            ...definition,
            tasks: visibleTasks.value.filter((task) => groupOf(task.status) === definition.key),
            collapsed: collapsed.value[definition.key],
        }))
        .filter((group) => group.tasks.length > 0),
)

/** 进行中的任务（不受筛选影响，用于顶部总进度）。 */
const activeTasks = computed(() =>
    tasks.value.filter((task) => activeStatuses.includes(task.status)),
)

/** 当前可见列表中已完成任务数量，用于清理按钮的禁用与计数提示。 */
const completedCount = computed(
    () => visibleTasks.value.filter((task) => groupOf(task.status) === 'completed').length,
)

/** 当前可见列表中异常结束任务数量（失败 / 取消 / 中断）。 */
const abnormalCount = computed(
    () =>
        visibleTasks.value.filter((task) =>
            abnormalStatuses.includes(task.status as TaskTerminalStatus),
        ).length,
)

/** 当前可见列表是否已全部勾选。 */
const allSelected = computed(
    () => visibleTasks.value.length > 0 && selected.value.size === visibleTasks.value.length,
)

/** 是否只勾选了部分任务，用于全选框的半选态。 */
const partlySelected = computed(() => selected.value.size > 0 && !allSelected.value)

/** 当前清理动作涉及的任务数量。 */
const clearCount = computed(() => {
    if (clearKind.value === 'selected') {
        return selected.value.size
    }
    if (clearKind.value === 'completed') {
        return completedCount.value
    }
    return abnormalCount.value
})

/** 清理确认框标题。 */
const clearTitle = computed(() => {
    if (clearKind.value === 'selected') {
        return t('tasks.deleteSelected')
    }
    if (clearKind.value === 'completed') {
        return t('tasks.clearCompleted')
    }
    if (clearKind.value === 'abnormal') {
        return t('tasks.clearAbnormal')
    }
    return ''
})

/** 清理确认框正文，按动作区分文案并带上数量。 */
const clearMessage = computed(() => {
    const count = clearCount.value
    if (clearKind.value === 'selected') {
        return t('tasks.confirmDeleteSelected', { count })
    }
    if (clearKind.value === 'completed') {
        return t('tasks.confirmClearCompleted', { count })
    }
    if (clearKind.value === 'abnormal') {
        return t('tasks.confirmClearAbnormal', { count })
    }
    return ''
})

let timer: number | undefined
let reloadTimer: number | undefined
let noticeTimer: number | undefined
let unsubscribe: (() => void) | null = null

/**
 * 列表请求序号。
 *
 * 筛选切换、定时轮询与引擎事件刷新都可能并发触发 load()，先发出的请求可能后返回；
 * 用自增序号标记归属，只有序号仍是当前值的响应才允许写入状态。
 */
let loadId = 0

/**
 * Reload shortly after an engine event, coalescing bursts of progress events.
 *
 * @returns Nothing
 */
function scheduleReload(): void {
    if (reloadTimer !== undefined) {
        return
    }
    reloadTimer = window.setTimeout(() => {
        reloadTimer = undefined
        void load()
    }, 300)
}

/** 读取任务列表。 */
async function load(): Promise<void> {
    // 先占号再请求：后续每次状态写入都要确认自己仍是最新一次加载。
    const current = ++loadId
    try {
        const page = await listTasks(
            statusFilter.value || undefined,
            albumFilter.value || undefined,
            200,
        )
        // 过期响应直接丢弃，不覆盖列表，也不清除当前错误。
        if (current !== loadId) {
            return
        }
        tasks.value = page.items
        error.value = null
    } catch (caught) {
        // 过期请求的错误同样丢弃，避免旧失败盖住新列表。
        if (current !== loadId) {
            return
        }
        error.value = describeIpcError(caught, t('common.error'))
    } finally {
        // 只有最新请求负责收尾 loading，过期请求不得提前结束新请求的加载态。
        if (current === loadId) {
            loading.value = false
        }
    }
}

/**
 * Run a task action and refresh the list.
 *
 * @param task Task summary
 * @param action Engine action
 * @returns Nothing
 */
async function runAction(task: TaskSummary, action: () => Promise<unknown>): Promise<void> {
    if (busy.value.has(task.id)) {
        return
    }
    const next = new Set(busy.value)
    next.add(task.id)
    busy.value = next
    try {
        await action()
        await load()
    } catch (caught) {
        error.value = describeIpcError(caught, t('common.error'))
    } finally {
        const cleared = new Set(busy.value)
        cleared.delete(task.id)
        busy.value = cleared
    }
}

/**
 * Start or continue a task.
 *
 * @param task Task summary
 * @returns Nothing
 */
function start(task: TaskSummary): Promise<void> {
    return runAction(task, () => startTask(task.id))
}

/**
 * Pause a running task.
 *
 * @param task Task summary
 * @returns Nothing
 */
function pause(task: TaskSummary): Promise<void> {
    return runAction(task, () => pauseTask(task.id))
}

/**
 * Resume a paused task.
 *
 * @param task Task summary
 * @returns Nothing
 */
function resume(task: TaskSummary): Promise<void> {
    return runAction(task, () => resumeTask(task.id))
}

/**
 * Stop a task.
 *
 * @param task Task summary
 * @returns Nothing
 */
function stop(task: TaskSummary): Promise<void> {
    return runAction(task, () => cancelTask(task.id))
}

/**
 * Ask for confirmation before deleting a task record.
 *
 * @param task Task summary
 * @returns Nothing
 */
function remove(task: TaskSummary): void {
    removeTarget.value = task
}

/** 删除等待确认的单条任务记录。 */
async function confirmRemove(): Promise<void> {
    // 确认按钮可能被连点，进行中直接忽略，避免同一条记录重复删除。
    if (removing.value) {
        return
    }
    const task = removeTarget.value
    if (!task) {
        return
    }
    removing.value = true
    try {
        await runAction(task, () => deleteTask(task.id))
        removeTarget.value = null
    } finally {
        removing.value = false
    }
}

/**
 * Retry a failed or cancelled task with the same parameters.
 *
 * @param task Task summary
 * @returns Nothing
 */
function retry(task: TaskSummary): Promise<void> {
    return runAction(task, () => retryTask(task.id))
}

/** 批量模式下切换单条任务的勾选状态。 */
function toggleTask(task: TaskSummary, checked: boolean): void {
    const next = new Set(selected.value)
    if (checked) {
        next.add(task.id)
    } else {
        next.delete(task.id)
    }
    selected.value = next
}

/** 全选或取消全选当前可见的任务。 */
function toggleAll(checked: boolean): void {
    selected.value = checked ? new Set(visibleTasks.value.map((task) => task.id)) : new Set()
}

/** 进入或退出批量模式，进出时清空勾选。 */
function toggleBatch(): void {
    batchMode.value = !batchMode.value
    selected.value = new Set()
}

/**
 * 折叠或展开一个分组。
 *
 * @param key 分组键
 * @returns 无
 */
function toggleGroup(key: TaskGroupKey): void {
    collapsed.value = { ...collapsed.value, [key]: !collapsed.value[key] }
}

/** 回到相册页，空态的主行动入口。 */
function goAlbums(): void {
    requestView('albums')
}

/**
 * 打开清理确认框。
 *
 * @param kind 清理动作
 * @returns 无
 */
function openClear(kind: 'selected' | 'completed' | 'abnormal'): void {
    // 清理进行中忽略新的打开请求，保持对话框与进行中的动作一致。
    if (clearing.value) {
        return
    }
    clearKind.value = kind
    error.value = null
}

/**
 * 短暂显示清理结果提示。
 *
 * @param count 实际清理数量
 * @returns 无
 */
function showNotice(count: number): void {
    notice.value = t('tasks.cleared', { count })
    if (noticeTimer !== undefined) {
        window.clearTimeout(noticeTimer)
    }
    noticeTimer = window.setTimeout(() => {
        notice.value = null
        noticeTimer = undefined
    }, 4000)
}

/** 执行已确认的清理动作，成功后刷新列表并提示。 */
async function confirmClear(): Promise<void> {
    const kind = clearKind.value
    if (!kind || clearing.value) {
        return
    }
    clearing.value = true
    try {
        let deleted = 0
        if (kind === 'selected') {
            const ids = [...selected.value]
            if (ids.length > 0) {
                deleted = (await clearTasks({ ids })).deleted
            }
            selected.value = new Set()
            batchMode.value = false
        } else if (kind === 'completed') {
            // 部分完成与已完成同属「已完成」分组，清理时一并移除。
            deleted = (await clearTasks({ statuses: [...completedGroupStatuses] })).deleted
        } else {
            deleted = (await clearTasks({ statuses: [...abnormalStatuses] })).deleted
        }
        clearKind.value = null
        await load()
        showNotice(deleted)
    } catch (caught) {
        error.value = describeIpcError(caught, t('common.error'))
    } finally {
        clearing.value = false
    }
}

watch([statusFilter, albumFilter, onlyActive, typeFilter], () => {
    void load()
})

// 列表刷新或筛选变化后，丢弃已不可见的勾选 id，避免清理到列表外的任务。
watch(visibleTasks, () => {
    const visible = new Set(visibleTasks.value.map((task) => task.id))
    const next = new Set([...selected.value].filter((id) => visible.has(id)))
    if (next.size !== selected.value.size) {
        selected.value = next
    }
})

/** 启动任务列表轮询；离开页面时停掉，避免隐藏页继续打 IPC。 */
function startPolling(): void {
    if (timer !== undefined) {
        window.clearInterval(timer)
    }
    timer = window.setInterval(() => {
        if (activeTasks.value.length > 0) {
            void load()
        }
    }, 5000)
}

/** 停止任务列表轮询。 */
function stopPolling(): void {
    if (timer !== undefined) {
        window.clearInterval(timer)
        timer = undefined
    }
}

// 侧栏点击「任务」：回到列表顶部，不改变当前筛选条件。
useNavHome({
    view: 'tasks',
    reset: () => resetScrollTop(() => pageRef.value),
})

/** 订阅任务引擎事件；重复调用安全（已有订阅时直接返回）。 */
function subscribeTaskEvents(): void {
    if (unsubscribe) {
        return
    }
    unsubscribe = window.picturex.engine.onEvent((event) => {
        if (event.type === 'task.status' || event.type === 'task.progress') {
            scheduleReload()
        }
    })
}

/** 解除任务事件订阅并清掉挂起的重载定时器（失活/卸载时调用，UI-07）。 */
function unsubscribeTaskEvents(): void {
    unsubscribe?.()
    unsubscribe = null
    if (reloadTimer !== undefined) {
        window.clearTimeout(reloadTimer)
        reloadTimer = undefined
    }
}

onMounted(() => {
    void load()
    void listAlbums()
        .then((page) => {
            albumOptions.value = [
                { label: t('tasks.allAlbums'), value: '' },
                ...page.items.map((album) => ({ label: album.name, value: album.id })),
            ]
        })
        .catch(() => {
            albumOptions.value = [{ label: t('tasks.allAlbums'), value: '' }]
        })
    startPolling()
    subscribeTaskEvents()
    window.addEventListener(APP_EVENTS.resume, scheduleReload)
})

onActivated(() => {
    window.addEventListener(APP_EVENTS.resume, scheduleReload)
    startPolling()
    subscribeTaskEvents()
    // 缓存期间可能错过状态变化，激活时补一次。
    void load()
})

onDeactivated(() => {
    window.removeEventListener(APP_EVENTS.resume, scheduleReload)
    stopPolling()
    // 隐藏页不再响应任务事件，避免每条进度都拉一次列表（UI-07）。
    unsubscribeTaskEvents()
})

onBeforeUnmount(() => {
    window.removeEventListener(APP_EVENTS.resume, scheduleReload)
    stopPolling()
    unsubscribeTaskEvents()
    if (noticeTimer !== undefined) {
        window.clearTimeout(noticeTimer)
    }
})
</script>

<template>
    <section ref="pageRef" v-px-scrollbar class="tasks px-page-scroll">
        <PxPageHeader :title="t('tasks.title')" :subtitle="t('tasks.subtitle')">
            <template #actions>
                <label class="tasks__toggle">
                    <PxSwitch v-model="onlyActive" />
                    <span class="tasks__toggle-text">{{ t('tasks.onlyActive') }}</span>
                </label>
                <PxButton size="small" type="text" @click="toggleBatch">
                    {{ batchMode ? t('tasks.batchExit') : t('tasks.batchManage') }}
                </PxButton>
            </template>
        </PxPageHeader>

        <div class="tasks__filters">
            <PxSelect
                v-model="statusFilter"
                size="small"
                :options="statusOptions"
                :placeholder="t('tasks.filterStatus')"
            />
            <PxSelect
                v-model="albumFilter"
                size="small"
                :options="albumOptions"
                :placeholder="t('tasks.filterAlbum')"
            />
            <PxSelect
                v-model="typeFilter"
                size="small"
                :options="typeOptions"
                :placeholder="t('tasks.filterType')"
            />
        </div>

        <div v-if="activeTasks.length > 0" class="tasks__summary" role="status">
            <span class="tasks__summary-label">
                {{ t('tasks.activity', { count: activeTasks.length }) }}
            </span>
        </div>

        <div v-if="batchMode" class="tasks__batch">
            <span class="tasks__batch-select">
                <PxCheckbox
                    :model-value="allSelected"
                    :indeterminate="partlySelected"
                    :disabled="visibleTasks.length === 0"
                    :aria-label="t('tasks.selectAll')"
                    @update:model-value="toggleAll"
                />
                <span class="tasks__batch-text">{{ t('tasks.selectAll') }}</span>
            </span>
            <span class="tasks__batch-count">
                {{ t('tasks.selectedCount', { count: selected.size }) }}
            </span>
            <div class="tasks__batch-actions">
                <PxButton
                    size="small"
                    danger
                    :disabled="selected.size === 0"
                    @click="openClear('selected')"
                >
                    {{ t('tasks.deleteSelected') }}
                </PxButton>
            </div>
        </div>

        <div v-if="notice" class="tasks__notice" role="status">{{ notice }}</div>

        <PxStatePanel
            v-if="error"
            :retry-text="t('common.retry')"
            tone="error"
            :title="t('common.error')"
            :message="error"
            @retry="load"
        />
        <PxStatePanel v-else-if="loading" tone="loading" :title="t('common.loading')" />
        <div v-else-if="visibleTasks.length === 0" class="tasks__empty">
            <PxIcon class="tasks__empty-icon" name="tasks" :size="24" />
            <p class="tasks__empty-title">{{ t('tasks.empty') }}</p>
            <p class="tasks__empty-hint">{{ t('tasks.emptyHint') }}</p>
            <PxButton type="primary" @click="goAlbums">{{ t('tasks.emptyCta') }}</PxButton>
        </div>

        <div v-else class="tasks__groups">
            <section v-for="group in groups" :key="group.key" class="tasks__group">
                <TaskGroupHeader
                    :title="t(group.titleKey)"
                    :count="group.tasks.length"
                    :group="group.key"
                    :collapsed="group.collapsed"
                    :toggle-label="
                        t('tasks.groupToggle', {
                            title: t(group.titleKey),
                            count: group.tasks.length,
                        })
                    "
                    @toggle="toggleGroup(group.key)"
                >
                    <PxButton
                        v-if="group.key === 'completed'"
                        size="small"
                        type="text"
                        @click="openClear('completed')"
                    >
                        {{ t('tasks.clearCompleted') }}
                    </PxButton>
                    <PxButton
                        v-if="group.key === 'failed'"
                        size="small"
                        type="text"
                        @click="openClear('abnormal')"
                    >
                        {{ t('tasks.clearAbnormal') }}
                    </PxButton>
                </TaskGroupHeader>

                <TaskList
                    v-if="!group.collapsed"
                    :tasks="group.tasks"
                    :busy-ids="busy"
                    :selectable="batchMode"
                    :selected="selected"
                    @start="start"
                    @pause="pause"
                    @resume="resume"
                    @stop="stop"
                    @retry="retry"
                    @remove="remove"
                    @toggle="toggleTask"
                />
            </section>
        </div>

        <PxDialog
            :open="removeTarget !== null"
            :title="t('tasks.delete')"
            :ok-text="t('common.confirm')"
            :cancel-text="t('common.cancel')"
            :confirm-loading="removing"
            @confirm="confirmRemove"
            @cancel="removeTarget = null"
        >
            <p class="tasks__confirm">{{ t('tasks.confirmDelete') }}</p>
        </PxDialog>

        <PxDialog
            :open="clearKind !== null"
            :title="clearTitle"
            :ok-text="t('common.confirm')"
            :cancel-text="t('common.cancel')"
            :confirm-loading="clearing"
            @confirm="confirmClear"
            @cancel="clearKind = null"
        >
            <p class="tasks__confirm">{{ clearMessage }}</p>
        </PxDialog>
    </section>
</template>

<style scoped>
.tasks__confirm {
    margin: 0;
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-14);
    line-height: var(--px-line-height-relaxed);
}

.tasks__filters {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--px-space-8);
}

.tasks__filters > * {
    flex: 0 1 auto;
    min-width: 140px;
}

/* 「只看进行中」开关：整块可点，文案与开关同一行高。 */
.tasks__toggle {
    display: inline-flex;
    align-items: center;
    gap: var(--px-space-8);
    cursor: pointer;
}

.tasks__toggle-text {
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    white-space: nowrap;
}

/* 进行中任务计数：只报数量，不再汇总整体百分比。 */
.tasks__summary {
    display: flex;
    align-items: center;
    padding: var(--px-space-8) var(--px-space-12);
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-12);
    background: var(--px-color-bg-1);
}

.tasks__summary-label {
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
}

.tasks__batch {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--px-space-8);
    padding: var(--px-space-4) var(--px-space-12);
    border: 1px solid var(--px-color-border);
    border-radius: var(--px-radius-12);
    background: var(--px-color-bg-1);
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
}

.tasks__batch-select {
    display: flex;
    align-items: center;
    gap: var(--px-space-4);
}

.tasks__batch-count {
    color: var(--px-color-text-3);
    font-variant-numeric: tabular-nums;
}

.tasks__batch-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--px-space-8);
    margin-inline-start: auto;
}

.tasks__notice {
    padding: var(--px-space-4) var(--px-space-12);
    border-radius: var(--px-radius-12);
    background: var(--px-color-bg-2);
    color: var(--px-color-success-fg);
    font-size: var(--px-font-size-12);
}

/* 空态：说明 + 主行动按钮，避免只剩一句「暂无任务」。 */
.tasks__empty {
    display: flex;
    flex: 1;
    min-height: 0;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: var(--px-space-8);
    padding: var(--px-space-40) var(--px-space-16);
    text-align: center;
}

.tasks__empty-icon {
    color: var(--px-color-text-4);
}

.tasks__empty-title {
    margin: 0;
    font-size: var(--px-font-size-16);
    font-weight: var(--px-font-weight-medium);
}

.tasks__empty-hint {
    max-width: 42ch;
    margin: 0 0 var(--px-space-8);
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-relaxed);
}

.tasks__groups {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-16);
}

.tasks__group {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-4);
}

@media (min-width: 840px) {
    .tasks__group {
        gap: var(--px-space-8);
    }
}
</style>
