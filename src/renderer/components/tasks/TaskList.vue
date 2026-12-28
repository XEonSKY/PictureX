<script setup lang="ts">
import { computed, ref } from 'vue'
import type { TaskSummary } from '../../contracts'
import PxButton from '../../design-system/components/PxButton.vue'
import { t } from '../../util/i18n'
import TaskRow from './TaskRow.vue'

/** 任务列表属性。 */
const props = defineProps<{
    /** 该分组内的任务，按引擎返回顺序。 */
    tasks: TaskSummary[]
    /** 正在执行操作的任务 ID 集合。 */
    busyIds: ReadonlySet<string>
    /** 是否处于批量管理模式。 */
    selectable: boolean
    /** 批量模式下已勾选的任务 ID 集合。 */
    selected: ReadonlySet<string>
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

/** 每次追加渲染的行数。 */
const chunkSize = 40

/** 当前已渲染的行数。 */
const shown = ref(chunkSize)

/** 实际渲染的任务：先只渲染首屏若干行，避免上千条一次性铺开。 */
const rendered = computed(() => props.tasks.slice(0, shown.value))

/** 还有多少行未渲染。 */
const remaining = computed(() => Math.max(0, props.tasks.length - shown.value))

/** 追加渲染下一批。 */
function showMore(): void {
    shown.value += chunkSize
}
</script>

<template>
    <ul class="task-list">
        <TaskRow
            v-for="task in rendered"
            :key="task.id"
            :task="task"
            :busy="props.busyIds.has(task.id)"
            :selectable="props.selectable"
            :selected="props.selected.has(task.id)"
            @start="emit('start', $event)"
            @pause="emit('pause', $event)"
            @resume="emit('resume', $event)"
            @stop="emit('stop', $event)"
            @retry="emit('retry', $event)"
            @remove="emit('remove', $event)"
            @toggle="(task, checked) => emit('toggle', task, checked)"
        />
        <li v-if="remaining > 0" class="task-list__more">
            <PxButton size="small" @click="showMore">
                {{ t('tasks.showMore', { count: remaining }) }}
            </PxButton>
        </li>
    </ul>
</template>

<style scoped>
.task-list {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-4);
    margin: 0;
    padding: 0;
    list-style: none;
}

.task-list__more {
    display: flex;
    justify-content: center;
    padding-block: var(--px-space-4);
    list-style: none;
}
</style>
