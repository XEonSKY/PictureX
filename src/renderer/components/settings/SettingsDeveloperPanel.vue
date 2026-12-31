<script setup lang="ts">
import { computed, defineAsyncComponent, onMounted, ref, watch } from 'vue'
import type { DebugApiStatus, Settings } from '../../contracts'
import PxSelect from '../../design-system/components/PxSelect.vue'
import PxSwitch from '../../design-system/components/PxSwitch.vue'
import { t } from '../../util/i18n'
import SettingsRow from './SettingsRow.vue'
import SettingsSection from './SettingsSection.vue'

// 性能面板只在开关打开时加载：它带诊断读取与表格样式，不该进入设置页首屏。
const SettingsPerformancePanel = defineAsyncComponent(
    () => import('./SettingsPerformancePanel.vue'),
)

/** 默认调试 API 端口，与主进程保持一致。 */
const defaultPort = 8787

/** 组件属性：开发者分区的设置草稿。 */
const props = defineProps<{
    /** 当前设置草稿。 */
    settings: Settings
}>()

/** 组件事件：向父页面回传设置字段补丁。 */
const emit = defineEmits<{
    /** 回传设置字段补丁。 */
    change: [patch: Partial<Settings>]
}>()

/** 调试 API 实际状态，由主进程读取，避免前端拼地址。 */
const status = ref<DebugApiStatus | null>(null)

/** 开发者模式双向绑定。 */
const developerMode = computed({
    get: () => props.settings.developerMode,
    set: (value: boolean) => {
        emit('change', { developerMode: value })
    },
})

/** 调试 API 开关：开启时使用默认端口，关闭时写 null。 */
const debugApiEnabled = computed({
    get: () => props.settings.debugApiPort !== null,
    set: (value: boolean) => {
        emit('change', {
            debugApiPort: value ? (props.settings.debugApiPort ?? defaultPort) : null,
        })
    },
})

/** 自动恢复任务双向绑定。 */
const autoResumeTasks = computed({
    get: () => props.settings.autoResumeTasks,
    set: (value: boolean) => {
        emit('change', { autoResumeTasks: value })
    },
})

/** 性能面板开关：仅控制本地显隐，不写入设置文件。 */
const perfPanelOpen = ref(false)

/** 日志级别选项。 */
const logLevelOptions = [
    { label: 'debug', value: 'debug' },
    { label: 'info', value: 'info' },
    { label: 'warn', value: 'warn' },
    { label: 'error', value: 'error' },
]

/** 日志保留天数选项。 */
const retentionOptions = ['7', '14', '30', '90', '180'].map((value) => ({
    label: t('settings.logRetentionDaysValue', { days: Number(value) }),
    value,
}))

/**
 * 应用日志级别。
 *
 * @param value 下拉框原始值
 * @returns 无
 */
function applyLogLevel(value: string): void {
    if (value === 'debug' || value === 'info' || value === 'warn' || value === 'error') {
        emit('change', { logLevel: value })
    }
}

/**
 * 应用日志保留天数。
 *
 * @param value 下拉框原始值
 * @returns 无
 */
function applyRetention(value: string): void {
    const days = Number(value)
    if (Number.isInteger(days) && days >= 1 && days <= 365) {
        emit('change', { logRetentionDays: days })
    }
}

/** 展示用地址；未开启时为占位文案。 */
const debugApiUrl = computed(() => status.value?.url ?? t('settings.debugApiOff'))

/** 刷新主进程上报的调试 API 状态。 */
async function refreshStatus(): Promise<void> {
    try {
        status.value = await window.picturex.app.getDebugApiStatus()
    } catch {
        status.value = null
    }
}

watch(
    () => props.settings.debugApiPort,
    () => {
        void refreshStatus()
    },
)

onMounted(() => {
    void refreshStatus()
})
</script>

<template>
    <SettingsSection :title="t('settings.group.developer')">
        <SettingsRow :label="t('settings.developer')" :hint="t('settings.developerHint')">
            <PxSwitch v-model="developerMode" :aria-label="t('settings.developer')" />
        </SettingsRow>
        <SettingsRow :label="t('settings.debugApi')" :hint="t('settings.debugApiHint')">
            <PxSwitch v-model="debugApiEnabled" :aria-label="t('settings.debugApi')" />
        </SettingsRow>
        <SettingsRow :label="t('settings.debugApiUrl')" control="grow">
            <code class="debug-api px-selectable">{{ debugApiUrl }}</code>
        </SettingsRow>
    </SettingsSection>

    <SettingsSection :title="t('settings.performancePanel')">
        <SettingsRow
            :label="t('settings.performancePanel')"
            :hint="t('settings.performancePanelHint')"
        >
            <PxSwitch v-model="perfPanelOpen" :aria-label="t('settings.performancePanel')" />
        </SettingsRow>
    </SettingsSection>
    <!-- 开关式性能面板：打开后才异步加载并读取诊断数据（分段耗时/I/O 计数，无 PII）。 -->
    <SettingsPerformancePanel v-if="perfPanelOpen" />

    <SettingsSection :title="t('settings.tasksAndLogs')">
        <SettingsRow
            :label="t('settings.autoResumeTasks')"
            :hint="t('settings.autoResumeTasksHint')"
        >
            <PxSwitch v-model="autoResumeTasks" :aria-label="t('settings.autoResumeTasks')" />
        </SettingsRow>
        <SettingsRow :label="t('settings.logLevel')" :hint="t('settings.logLevelHint')">
            <PxSelect
                :model-value="props.settings.logLevel"
                :options="logLevelOptions"
                :max-width="140"
                @update:model-value="applyLogLevel"
            />
        </SettingsRow>
        <SettingsRow
            :label="t('settings.logRetentionDays')"
            :hint="t('settings.logRetentionDaysHint')"
        >
            <PxSelect
                :model-value="String(props.settings.logRetentionDays)"
                :options="retentionOptions"
                :max-width="140"
                @update:model-value="applyRetention"
            />
        </SettingsRow>
    </SettingsSection>
</template>

<style scoped>
.debug-api {
    overflow: hidden;
    min-width: 0;
    flex: 1 1 200px;
    padding: var(--px-space-8) var(--px-space-12);
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-8);
    background: var(--px-color-bg-2);
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    line-height: 18px;
    text-overflow: ellipsis;
    white-space: nowrap;
    user-select: text;
}
</style>
