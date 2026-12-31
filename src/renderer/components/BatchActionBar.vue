<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { PixivBatchAction } from '../pixiv/module'
import PxBulkBar from '../design-system/components/PxBulkBar.vue'
import PxDialog from '../design-system/components/PxDialog.vue'
import PxIcon from '../design-system/components/PxIcon.vue'
import PxIconButton from '../design-system/components/PxIconButton.vue'
import { batchAssets } from '../util/engine'
import { t } from '../util/i18n'
import { describeIpcError } from '../util/ipc-error'
import { notifySuccess } from '../util/notify'
import { pixivBatchActions } from '../pixiv/module'

/** PxIcon 接受的图标名类型。 */
type PxIconName = InstanceType<typeof PxIcon>['$props']['name']

/**
 * 把内置模块的字符串图标名收敛为 PxIcon 的联合类型。
 *
 * @param value 图标名
 * @returns 图标名
 */
function asIcon(value: string): PxIconName {
    return value as PxIconName
}

/** 批量动作种类，与引擎 `batchAssets` 的 action 取值一致。 */
type BatchAction = 'delete' | 'restore' | 'favorite' | 'unfavorite'

/**
 * 组件属性。
 *
 * 两种用法：
 * 1. 相册页：传 `albumId` 与 `seqs`，本组件直接调用相册级批量接口；
 * 2. 跨相册场景：只传 `count`，点击动作时抛出 `action` 事件，由父组件按相册分组提交。
 */
const props = withDefaults(
    defineProps<{
        /** 目标相册 id；为空表示由父组件负责提交。 */
        albumId?: number
        /** 选中的资产序号，相册页用法。 */
        seqs?: number[]
        /** 选中数量；未给出时回落到 `seqs` 长度。 */
        count?: number
        /** 选择是否来自回收站。 */
        trash?: boolean
        /** 删除前是否二次确认。 */
        confirmDelete?: boolean
        /** 批量条旁的附加说明行，例如跨相册分组提示。 */
        hint?: string | null
        /** 父组件提交中。 */
        busy?: boolean
        /** 父组件提交错误。 */
        errorMessage?: string | null
        /** 是否允许批量打标签。 */
        allowTag?: boolean
        /** 是否允许批量重命名。 */
        allowRename?: boolean
        /** 当前已加载的可选资产数量；大于选中数时显示「全选」。 */
        selectableCount?: number
    }>(),
    {
        albumId: 0,
        seqs: () => [],
        count: 0,
        trash: false,
        confirmDelete: false,
        hint: null,
        busy: false,
        errorMessage: null,
        allowTag: true,
        allowRename: true,
        selectableCount: 0,
    },
)

const emit = defineEmits<{
    /** 清空选择。 */
    cleared: []
    /** 全选当前已加载的资产。 */
    'select-all': []
    /** 相册页批量操作完成，携带影响数量。 */
    done: [count: number]
    /** 请求打开批量重命名弹窗，由父页面负责实现。 */
    rename: []
    /** 请求打开批量标签弹窗：add 打标签、remove 去标签。 */
    tag: [mode: 'add' | 'remove']
    /** 跨相册场景请求父组件提交某个动作。 */
    action: [action: BatchAction]
    /** 内置批量操作完成，由父页面刷新列表。 */
    completed: []
}>()

/** 本组件自身的提交状态（相册页用法）。 */
const pending = ref(false)
/** 相册页用法的错误提示。 */
const error = ref<string | null>(null)
/** 删除确认弹窗是否可见。 */
const deleteOpen = ref(false)
/** 内置批量操作及其可用状态。 */
const moduleActions = ref<{ action: PixivBatchAction; available: boolean }[]>([])
/** 内置操作探测的请求序号，选中项变化后旧结果直接丢弃。 */
let moduleProbeToken = 0

/** 实际选中的数量。 */
const selectionCount = computed<number>(() => (props.count > 0 ? props.count : props.seqs.length))

/** 任一来源处于提交中时禁用动作。 */
const busyState = computed<boolean>(() => props.busy || pending.value)

/** 对外展示的错误提示，父组件的错误优先。 */
const shownError = computed<string | null>(() => props.errorMessage ?? error.value)

/**
 * 执行一次批量动作。
 *
 * 绑定相册时直接提交；没有相册上下文时只抛出事件，由父组件按相册分组提交。
 *
 * @param action 批量动作
 * @returns 无
 */
async function run(action: BatchAction): Promise<void> {
    if (busyState.value || selectionCount.value === 0) {
        return
    }
    if (!props.albumId || props.seqs.length === 0) {
        emit('action', action)
        return
    }
    pending.value = true
    error.value = null
    try {
        const result = await batchAssets(props.albumId, props.seqs, action)
        notifySuccess(t('batch.done', { count: result.affected }))
        emit('done', result.affected)
        emit('cleared')
    } catch (caught) {
        error.value = describeIpcError(caught, t('common.error'))
    } finally {
        pending.value = false
    }
}

/**
 * 探测内置批量操作在当前选择下是否可用。
 *
 * 相册或选择为空、回收站场景直接跳过；单项探测失败按不可用处理。
 *
 * @returns 无
 */
async function probeModuleActions(): Promise<void> {
    const token = ++moduleProbeToken
    moduleActions.value = []
    if (props.trash || !props.albumId || props.seqs.length === 0) {
        return
    }
    const albumId = props.albumId
    const seqs = [...props.seqs]
    const states = await Promise.all(
        pixivBatchActions.value.map(async (action) => ({
            action,
            available: await action.available({ albumId, seqs }).catch(() => false),
        })),
    )
    if (token !== moduleProbeToken) {
        return
    }
    moduleActions.value = states.filter((state) => state.available)
}

watch(
    () => [props.albumId, props.trash, props.seqs, pixivBatchActions.value.length] as const,
    () => {
        void probeModuleActions()
    },
    { immediate: true, deep: false },
)

/**
 * 执行一个内置批量操作。
 *
 * @param action 操作定义
 * @returns 无
 */
async function runModuleAction(action: PixivBatchAction): Promise<void> {
    if (busyState.value || !props.albumId || props.seqs.length === 0) {
        return
    }
    pending.value = true
    error.value = null
    try {
        await action.run({ albumId: props.albumId, seqs: [...props.seqs] })
        emit('completed')
    } catch (caught) {
        error.value = describeIpcError(caught, t('common.error'))
    } finally {
        pending.value = false
    }
}

/**
 * 清空当前选择。
 *
 * @returns 无
 */
function clear(): void {
    error.value = null
    emit('cleared')
}

/**
 * 需要时先请求删除确认，否则直接执行删除。
 *
 * @returns 无
 */
function requestDelete(): void {
    if (props.confirmDelete) {
        deleteOpen.value = true
        return
    }
    void run('delete')
}

/**
 * 确认待处理的删除。
 *
 * @returns 无
 */
async function confirmBatchDelete(): Promise<void> {
    deleteOpen.value = false
    await run('delete')
}
</script>

<template>
    <div v-if="selectionCount > 0" class="batch-bar">
        <PxBulkBar
            :count="selectionCount"
            placement="bottom"
            variant="capsule"
            :busy="busyState"
            :hint="props.hint"
            :error="shownError"
            :selectable-count="props.selectableCount"
            :select-all-label="t('batch.selectAll')"
            :clear-label="t('batch.clear')"
            :label="t('batch.selected', { count: selectionCount })"
            @select-all="emit('select-all')"
            @clear="clear"
        >
            <template #info>
                <span class="batch-bar__count">
                    {{ t('batch.selected', { count: selectionCount }) }}
                </span>
            </template>
            <template #actions>
                <template v-if="props.trash">
                    <PxIconButton
                        size="small"
                        type="primary"
                        :label="t('batch.restore')"
                        :disabled="busyState"
                        @click="run('restore')"
                    >
                        <PxIcon name="restore" :size="16" />
                    </PxIconButton>
                </template>
                <template v-else>
                    <PxIconButton
                        size="small"
                        type="primary"
                        :label="t('batch.favorite')"
                        :disabled="busyState"
                        @click="run('favorite')"
                    >
                        <PxIcon name="star-filled" :size="16" />
                    </PxIconButton>
                    <PxIconButton
                        size="small"
                        :label="t('batch.unfavorite')"
                        :disabled="busyState"
                        @click="run('unfavorite')"
                    >
                        <PxIcon name="star" :size="16" />
                    </PxIconButton>
                    <PxIconButton
                        size="small"
                        :label="t('batch.rename')"
                        :disabled="busyState || !props.allowRename"
                        @click="emit('rename')"
                    >
                        <PxIcon name="edit" :size="16" />
                    </PxIconButton>
                    <PxIconButton
                        size="small"
                        :label="t('batch.tag')"
                        :disabled="busyState || !props.allowTag"
                        @click="emit('tag', 'add')"
                    >
                        <PxIcon name="tag" :size="16" />
                    </PxIconButton>
                    <PxIconButton
                        size="small"
                        :label="t('batch.untag')"
                        :disabled="busyState || !props.allowTag"
                        @click="emit('tag', 'remove')"
                    >
                        <PxIcon name="tag-off" :size="16" />
                    </PxIconButton>
                    <PxIconButton
                        v-for="state in moduleActions"
                        :key="state.action.key"
                        size="small"
                        :label="t(state.action.labelKey)"
                        :loading="pending"
                        :disabled="busyState"
                        @click="runModuleAction(state.action)"
                    >
                        <PxIcon :name="asIcon(state.action.icon)" :size="16" />
                    </PxIconButton>
                    <PxIconButton
                        class="batch-bar__danger"
                        size="small"
                        :label="t('batch.delete')"
                        :disabled="busyState"
                        @click="requestDelete"
                    >
                        <PxIcon name="trash" :size="16" />
                    </PxIconButton>
                </template>
            </template>
        </PxBulkBar>

        <PxDialog
            :open="deleteOpen"
            :title="t('batch.delete')"
            :ok-text="t('common.confirm')"
            :cancel-text="t('common.cancel')"
            :confirm-loading="busyState"
            @confirm="confirmBatchDelete"
            @cancel="deleteOpen = false"
        >
            <p class="batch-bar__hint">
                {{ t('batch.deleteConfirm', { count: selectionCount }) }}
            </p>
        </PxDialog>
    </div>
</template>
<style scoped>
.batch-bar {
    margin: 0 var(--px-page-gutter) var(--px-space-12);
    isolation: isolate;
}

.batch-bar__count {
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-14);
    line-height: 20px;
    font-weight: 500;
}

.batch-bar__hint {
    margin: 0;
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-14);
    line-height: var(--px-line-height-relaxed);
}

.batch-bar__danger {
    color: var(--px-color-danger-fg);
}

@media (max-width: 599px) {
    .batch-bar {
        margin-inline: var(--px-space-12);
    }
}
</style>
