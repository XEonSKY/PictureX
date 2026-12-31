<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import type { SystemDiagnostics } from '../../contracts'
import PxIcon from '../../design-system/components/PxIcon.vue'
import PxIconButton from '../../design-system/components/PxIconButton.vue'
import { getBootMarks } from '../../util/boot-timing'
import { getDiagnostics } from '../../util/engine'
import { formatBytes } from '../../util/format'
import { describeIpcError } from '../../util/ipc-error'
import { getInputLatencySnapshot, type InputLatencySnapshot } from '../../util/input-latency'
import { t } from '../../util/i18n'
import SettingsSection from './SettingsSection.vue'

/** 组件属性：引擎是否就绪。 */
const props = withDefaults(
    defineProps<{
        /** 引擎是否就绪；未就绪时只展示占位说明。 */
        ready?: boolean
    }>(),
    { ready: true },
)

/** 最近一次诊断快照（含性能段）。 */
const diagnostics = ref<SystemDiagnostics | null>(null)
/** 是否正在读取。 */
const loading = ref(false)
/** 读取失败说明。 */
const error = ref<string | null>(null)
/** 输入延迟采样快照；每次刷新重新读取。 */
const input = ref<InputLatencySnapshot>(getInputLatencySnapshot())
/** 输入延迟采样器是否已安装。 */
const inputEnabled = ref(false)
/** 请求序号：连续刷新时丢弃过期响应。 */
let loadId = 0

/**
 * 格式化毫秒耗时，短耗时保留两位小数。
 *
 * @param value 毫秒
 * @returns 带单位的文本
 */
function formatMs(value: number): string {
    return `${value.toFixed(value < 10 ? 2 : 1)} ms`
}

/**
 * 读取渲染层启动分段，按耗时升序排列。
 *
 * @returns 阶段与耗时的条目
 */
const rendererMarks = computed<{ name: string; ms: number }[]>(() =>
    Object.entries(getBootMarks())
        .map(([name, ms]) => ({ name, ms }))
        .sort((left, right) => left.ms - right.ms),
)

/** 主进程启动分段，按耗时升序排列。 */
const mainMarks = computed<{ name: string; ms: number }[]>(() => {
    const marks = diagnostics.value?.performance.startupMarks ?? {}
    return Object.entries(marks)
        .map(([name, ms]) => ({ name, ms }))
        .sort((left, right) => left.ms - right.ms)
})

/** 写放大/I/O 计数段。 */
const io = computed(() => diagnostics.value?.performance.io ?? null)

/** 各模块计数，写语句多的排前面。 */
const ioModules = computed<{ name: string; statements: number; writes: number; rows: number }[]>(
    () => {
        const modules = io.value?.modules ?? {}
        return Object.entries(modules)
            .map(([name, item]) => ({
                name,
                statements: item.statements,
                writes: item.writeStatements,
                rows: item.rowsChanged,
            }))
            .sort((left, right) => right.writes - left.writes)
    },
)

/** 写预算条目（近 60 秒）。 */
const budgets = computed<{ name: string; commits: number; limit: number; exceeded: boolean }[]>(
    () => {
        const entries = io.value?.budgets ?? {}
        return Object.entries(entries).map(([name, item]) => ({
            name,
            commits: item.commitsLastMinute,
            limit: item.limitPerMinute,
            exceeded: item.exceeded,
        }))
    },
)

/** 当前生效的设备配置。 */
const profile = computed(() => diagnostics.value?.performance.deviceProfile ?? null)

/** 当前设备配置摘要。 */
const profileSummary = computed<string>(() => {
    const value = profile.value
    if (!value) {
        return t('perfPanel.noData')
    }
    return t('perfPanel.deviceSummary', {
        kind: value.kind,
        analysis: value.analysisConcurrency,
        import: value.importConcurrency,
        read: value.readConcurrency,
    })
})

/** 当前设备配置细节（预读、批写、mmap）。 */
const profileDetail = computed<string>(() => {
    const value = profile.value
    if (!value) {
        return ''
    }
    return t('perfPanel.deviceDetail', {
        readAhead: formatBytes(value.readAheadBytes),
        batchRows: value.writeBatchRows,
        mmap: value.mmapEnabled ? t('perfPanel.mmapOn') : t('perfPanel.mmapOff'),
    })
})

/** 刷新性能快照；引擎未就绪时只清空数据，不发请求。 */
async function load(): Promise<void> {
    if (!props.ready) {
        diagnostics.value = null
        loading.value = false
        return
    }
    const current = ++loadId
    loading.value = true
    error.value = null
    input.value = getInputLatencySnapshot()
    inputEnabled.value =
        typeof (window as { __PX_INPUT_METRICS__?: unknown }).__PX_INPUT_METRICS__ === 'function'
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

onMounted(() => {
    void load()
})
</script>

<template>
    <SettingsSection :title="t('perfPanel.title')" :hint="t('perfPanel.hint')" wide>
        <template #actions>
            <PxIconButton
                :label="t('perfPanel.refresh')"
                :loading="loading"
                :disabled="!props.ready"
                @click="load"
            >
                <PxIcon name="refresh" :size="16" />
            </PxIconButton>
        </template>

        <p v-if="!props.ready" class="perf__hint" role="status">
            {{ t('perfPanel.unavailable') }}
        </p>
        <p v-else-if="error" class="perf__error" role="alert">{{ error }}</p>
        <p v-else-if="loading && !diagnostics" class="perf__hint">{{ t('perfPanel.loading') }}</p>

        <template v-else>
            <div class="perf__block">
                <h3 class="perf__heading">{{ t('perfPanel.rendererBoot') }}</h3>
                <dl v-if="rendererMarks.length > 0" class="perf__list">
                    <div v-for="item in rendererMarks" :key="item.name" class="perf__row">
                        <dt class="perf__label">{{ item.name }}</dt>
                        <dd class="perf__value">{{ formatMs(item.ms) }}</dd>
                    </div>
                </dl>
                <p v-else class="perf__hint">{{ t('perfPanel.noData') }}</p>
            </div>

            <div class="perf__block">
                <h3 class="perf__heading">{{ t('perfPanel.mainStartup') }}</h3>
                <dl v-if="mainMarks.length > 0" class="perf__list">
                    <div v-for="item in mainMarks" :key="item.name" class="perf__row">
                        <dt class="perf__label">{{ item.name }}</dt>
                        <dd class="perf__value">{{ formatMs(item.ms) }}</dd>
                    </div>
                </dl>
                <p v-else class="perf__hint">{{ t('perfPanel.noData') }}</p>
            </div>

            <div class="perf__block">
                <h3 class="perf__heading">{{ t('perfPanel.deviceProfile') }}</h3>
                <p class="perf__line">{{ profileSummary }}</p>
                <p v-if="profileDetail" class="perf__hint">{{ profileDetail }}</p>
            </div>

            <div class="perf__block">
                <h3 class="perf__heading">{{ t('perfPanel.ioCounters') }}</h3>
                <template v-if="io">
                    <p v-if="!io.enabled" class="perf__hint">{{ t('perfPanel.ioDisabled') }}</p>
                    <p class="perf__line">
                        {{
                            t('perfPanel.ioStatements', {
                                statements: io.totals.statements,
                                writes: io.totals.writeStatements,
                                rows: io.totals.rowsChanged,
                            })
                        }}
                    </p>
                    <p class="perf__line">
                        {{
                            t('perfPanel.ioTx', {
                                commits: io.totals.commits,
                                rollbacks: io.totals.rollbacks,
                                opens: io.totals.opens,
                                closes: io.totals.closes,
                            })
                        }}
                    </p>
                    <ul v-if="ioModules.length > 0" class="perf__modules">
                        <li class="perf__module-title">{{ t('perfPanel.ioModules') }}</li>
                        <li v-for="item in ioModules" :key="item.name" class="perf__module">
                            <span class="perf__label">{{ item.name }}</span>
                            <span class="perf__value">
                                {{ item.statements }} / {{ item.writes }} / {{ item.rows }}
                            </span>
                        </li>
                    </ul>
                </template>
                <p v-else class="perf__hint">{{ t('perfPanel.noData') }}</p>
            </div>

            <div v-if="budgets.length > 0" class="perf__block">
                <h3 class="perf__heading">{{ t('perfPanel.budgets') }}</h3>
                <dl class="perf__list">
                    <div v-for="item in budgets" :key="item.name" class="perf__row">
                        <dt class="perf__label">{{ item.name }}</dt>
                        <dd class="perf__value" :class="{ 'perf__value--warn': item.exceeded }">
                            {{
                                t('perfPanel.budgetRow', {
                                    module: item.name,
                                    commits: item.commits,
                                    limit: item.limit,
                                })
                            }}
                            <span v-if="item.exceeded">· {{ t('perfPanel.budgetExceeded') }}</span>
                        </dd>
                    </div>
                </dl>
            </div>

            <div class="perf__block">
                <h3 class="perf__heading">{{ t('perfPanel.inputLatency') }}</h3>
                <p v-if="!inputEnabled" class="perf__hint">{{ t('perfPanel.inputDisabled') }}</p>
                <template v-else>
                    <p class="perf__line">
                        {{
                            t('perfPanel.inputSummary', {
                                samples: input.samples,
                                p75: input.p75.toFixed(1),
                                max: input.max.toFixed(1),
                                slow: input.slowInteractions,
                            })
                        }}
                    </p>
                    <p class="perf__hint">
                        {{
                            t('perfPanel.inputDetail', {
                                firstP75: input.firstInputP75.toFixed(1),
                                firstInputs: input.firstInputs,
                                longTasks: input.longTasks,
                            })
                        }}
                    </p>
                </template>
            </div>
        </template>
    </SettingsSection>
</template>

<style scoped>
.perf__block {
    display: flex;
    min-width: 0;
    flex-direction: column;
    gap: var(--px-space-4);
}

.perf__heading {
    margin: 0;
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    line-height: 18px;
    font-weight: var(--px-font-weight-medium);
}

.perf__list {
    display: flex;
    margin: 0;
    flex-direction: column;
    gap: var(--px-space-2);
}

.perf__row {
    display: grid;
    grid-template-columns: minmax(96px, 200px) minmax(0, 1fr);
    gap: var(--px-space-8);
    align-items: baseline;
}

.perf__label {
    overflow: hidden;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: 18px;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.perf__value {
    margin: 0;
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-12);
    line-height: 18px;
    font-variant-numeric: tabular-nums;
    overflow-wrap: anywhere;
}

.perf__value--warn {
    color: var(--px-color-warning-fg);
}

.perf__line {
    margin: 0;
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-12);
    line-height: 18px;
    font-variant-numeric: tabular-nums;
    overflow-wrap: anywhere;
}

.perf__hint {
    margin: 0;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-normal);
}

.perf__error {
    margin: 0;
    color: var(--px-color-danger-fg);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

.perf__modules {
    display: flex;
    margin: 0;
    padding: 0;
    flex-direction: column;
    gap: var(--px-space-2);
    list-style: none;
}

.perf__module-title {
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

.perf__module {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: var(--px-space-8);
}
</style>
