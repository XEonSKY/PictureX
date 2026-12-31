<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import type { LogFileContent, LogFileEntry, Settings } from '../contracts'
import PxButton from '../design-system/components/PxButton.vue'
import PxDialog from '../design-system/components/PxDialog.vue'
import PxEmpty from '../design-system/components/PxEmpty.vue'
import PxIcon from '../design-system/components/PxIcon.vue'
import PxIconButton from '../design-system/components/PxIconButton.vue'
import PxInput from '../design-system/components/PxInput.vue'
import PxSelect from '../design-system/components/PxSelect.vue'
import PxStatePanel from '../design-system/components/PxStatePanel.vue'
import { clearEngineLogs, exportEngineLogs, listLogFiles, readLogFile } from '../util/engine'
import { formatBytes } from '../util/format'
import { describeIpcError } from '../util/ipc-error'
import { t } from '../util/i18n'

/** 组件属性。 */
const props = withDefaults(
    defineProps<{
        /** 查看器是否打开。 */
        open: boolean
        /** 当前设置草稿；提供后可直接调整日志级别与保留天数。 */
        settings?: Settings | null
    }>(),
    { settings: null },
)

/** 组件事件。 */
const emit = defineEmits<{
    /** 请求关闭查看器。 */
    close: []
    /** 日志设置字段补丁。 */
    change: [patch: Partial<Settings>]
}>()

/** 可选的行数档位。 */
const lineOptions = ['200', '500', '1000', '2000'].map((value) => ({ label: value, value }))

/** 级别过滤器。 */
const levelFilters = computed(() => [
    { label: t('logs.filter.all'), value: 'all' },
    { label: t('logs.filter.info'), value: 'info' },
    { label: t('logs.filter.warn'), value: 'warn' },
    { label: t('logs.filter.error'), value: 'error' },
])

/** 日志级别排序，用于过滤与统计。 */
const levelRanks = { trace: 10, debug: 20, info: 30, warn: 40, error: 50, fatal: 60 } as const

/** 结构化日志行。 */
interface LogEntry {
    /** 稳定键 */
    key: number
    /** 时间文本 */
    time: string
    /** 级别 */
    level: keyof typeof levelRanks | 'raw'
    /** 消息 */
    message: string
    /** 附加字段（JSON 摘要） */
    detail: string
    /** 原始行，供复制 */
    raw: string
}

/** 日志目录绝对路径。 */
const dir = ref('')
/** 日志文件条目。 */
const files = ref<LogFileEntry[]>([])
/** 当前选中的文件名。 */
const selected = ref('')
/** 当前行数档位。 */
const lineSize = ref('500')
/** 当前文件内容。 */
const content = ref<LogFileContent | null>(null)
/** 文件列表读取中。 */
const loadingFiles = ref(false)
/** 文件内容读取中。 */
const loadingContent = ref(false)
/** 错误提示。 */
const error = ref<string | null>(null)
/** 操作提示。 */
const notice = ref<string | null>(null)
/** 操作提示是否失败。 */
const noticeFailed = ref(false)
/** 级别过滤。 */
const levelFilter = ref<'all' | 'info' | 'warn' | 'error'>('all')
/** 关键词过滤。 */
const search = ref('')
/** 清空确认态。 */
const confirmClear = ref(false)
/** 日志设置保存中。 */
const busyAction = ref(false)

/** 内容请求序号。 */
let contentId = 0
/** 提示定时器。 */
let noticeTimer: number | undefined

/** 解析后的条目。 */
const entries = computed<LogEntry[]>(() => {
    const lines = content.value?.lines ?? []
    return lines.map((line, index) => parseLine(line, index))
})

/** 级别统计。 */
const stats = computed<{ level: keyof typeof levelRanks | 'raw'; count: number }[]>(() => {
    const counts = new Map<keyof typeof levelRanks | 'raw', number>()
    for (const entry of entries.value) {
        counts.set(entry.level, (counts.get(entry.level) ?? 0) + 1)
    }
    return [...counts.entries()]
        .map(([level, count]) => ({ level, count }))
        .sort((left, right) => rankOf(right.level) - rankOf(left.level))
})

/** 统计条最大宽度基准。 */
const maxStat = computed<number>(() => Math.max(1, ...stats.value.map((item) => item.count)))

/** 过滤后的可见条目。 */
const visibleEntries = computed<LogEntry[]>(() => {
    const threshold =
        levelFilter.value === 'all'
            ? 0
            : levelFilter.value === 'info'
              ? 30
              : levelFilter.value === 'warn'
                ? 40
                : 50
    const keyword = search.value.trim().toLowerCase()
    return entries.value.filter((entry) => {
        if (rankOf(entry.level) < threshold) {
            return false
        }
        if (keyword === '') {
            return true
        }
        return (
            entry.message.toLowerCase().includes(keyword) ||
            entry.detail.toLowerCase().includes(keyword) ||
            entry.raw.toLowerCase().includes(keyword)
        )
    })
})

/** 单次渲染的最大日志行数：超大日志文件全量渲染会拖慢对话框打开与滚动。 */
const maxRenderedLines = 2000

/** 参与窗口化的条目上限（取前 maxRenderedLines 条，超出时展示截断提示）。 */
const limitedEntries = computed<LogEntry[]>(() => visibleEntries.value.slice(0, maxRenderedLines))

/** 单行固定高度（像素），与 .log-line 的 CSS 高度保持一致以支持定高虚拟滚动。 */
const logRowHeight = 22

/** 视口上下预渲染的行数。 */
const logOverscan = 16

/** 日志滚动容器。 */
const logContentElement = ref<HTMLElement | null>(null)

/** 当前滚动位置。 */
const logScrollTop = ref(0)

/** 当前视口高度。 */
const logViewportHeight = ref(480)

/** 窗口起始下标。 */
const renderedStart = computed<number>(() =>
    Math.max(0, Math.floor(logScrollTop.value / logRowHeight) - logOverscan),
)

/** 窗口结束下标（不含）。 */
const renderedEnd = computed<number>(() =>
    Math.min(
        limitedEntries.value.length,
        Math.ceil((logScrollTop.value + logViewportHeight.value) / logRowHeight) + logOverscan,
    ),
)

/** 实际渲染的条目：只渲染视口附近窗口，其余用上下占位高度保持滚动条总长。 */
const renderedEntries = computed<LogEntry[]>(() =>
    limitedEntries.value.slice(renderedStart.value, renderedEnd.value),
)

/** 窗口上方占位高度。 */
const topSpacerHeight = computed<number>(() => renderedStart.value * logRowHeight)

/** 窗口下方占位高度。 */
const bottomSpacerHeight = computed<number>(
    () => (limitedEntries.value.length - renderedEnd.value) * logRowHeight,
)

/**
 * 记录滚动位置与视口高度，驱动窗口重算。
 *
 * @param event 滚动事件
 * @returns 无
 */
function onLogScroll(event: Event): void {
    const element = event.target as HTMLElement | null
    if (!element) {
        return
    }
    logScrollTop.value = element.scrollTop
    logViewportHeight.value = element.clientHeight
}

/**
 * 把日志列表滚回顶部并同步视口高度。
 *
 * @returns 无
 */
async function resetLogScroll(): Promise<void> {
    await nextTick()
    logScrollTop.value = 0
    const element = logContentElement.value
    if (element) {
        element.scrollTop = 0
        logViewportHeight.value = element.clientHeight
    }
}

watch(limitedEntries, (next, previous) => {
    if (next !== previous) {
        void resetLogScroll()
    }
})

watch(
    () => content.value,
    () => {
        void resetLogScroll()
    },
)

/** 整段原始文本，供复制。 */
const logText = computed<string>(() => content.value?.lines.join('\n') ?? '')

/** 是否忙碌。 */
const busy = computed<boolean>(() => loadingFiles.value || loadingContent.value)

/** 日志级别选项。 */
const logLevelOptions = ['debug', 'info', 'warn', 'error'].map((value) => ({ label: value, value }))

/** 保留天数选项。 */
const retentionOptions = ['7', '14', '30', '90', '180'].map((value) => ({
    label: t('settings.logRetentionDaysValue', { days: Number(value) }),
    value,
}))

/**
 * 读取级别的权重。
 *
 * @param level 级别
 * @returns 权重；raw 视为信息级
 */
function rankOf(level: keyof typeof levelRanks | 'raw'): number {
    return level === 'raw' ? 30 : levelRanks[level]
}

/**
 * 把一行日志解析成结构化条目。
 *
 * 引擎日志是 pino JSON 行；解析失败的行（例如旧格式或截断）原样展示，不丢内容。
 *
 * @param line 原始行
 * @param index 行号
 * @returns 结构化条目
 */
function parseLine(line: string, index: number): LogEntry {
    try {
        const value = JSON.parse(line) as {
            level?: unknown
            time?: unknown
            msg?: unknown
            [key: string]: unknown
        }
        const levelNumber = typeof value.level === 'number' ? value.level : 30
        const level: keyof typeof levelRanks =
            levelNumber >= 60
                ? 'fatal'
                : levelNumber >= 50
                  ? 'error'
                  : levelNumber >= 40
                    ? 'warn'
                    : levelNumber >= 30
                      ? 'info'
                      : levelNumber >= 20
                        ? 'debug'
                        : 'trace'
        const normalizeTime = (raw: string | number): string => {
            if (typeof raw === 'number') {
                // pino 默认写秒级时间戳；兼容毫秒级旧日志。
                const ms = raw > 0 && raw < 1_000_000_000_000 ? raw * 1000 : raw
                return new Date(ms).toLocaleTimeString()
            }
            const parsed = new Date(raw)
            return Number.isNaN(parsed.getTime()) ? '' : parsed.toLocaleTimeString()
        }
        const time =
            typeof value.time === 'string' || typeof value.time === 'number'
                ? normalizeTime(value.time)
                : ''
        const rest: Record<string, unknown> = { ...value }
        delete rest['level']
        delete rest['time']
        delete rest['msg']
        delete rest['pid']
        delete rest['hostname']
        const detailKeys = Object.keys(rest)
        const detail =
            detailKeys.length === 0
                ? ''
                : JSON.stringify(Object.fromEntries(detailKeys.map((key) => [key, rest[key]])))
        return {
            key: index,
            time,
            level,
            message: typeof value.msg === 'string' ? value.msg : line,
            detail,
            raw: line,
        }
    } catch {
        return { key: index, time: '', level: 'raw', message: line, detail: '', raw: line }
    }
}

/**
 * 显示一次性提示。
 *
 * @param text 文案
 * @param failed 是否失败
 * @returns 无
 */
function showNotice(text: string, failed = false): void {
    notice.value = text
    noticeFailed.value = failed
    if (noticeTimer !== undefined) {
        window.clearTimeout(noticeTimer)
    }
    noticeTimer = window.setTimeout(() => {
        notice.value = null
        noticeTimer = undefined
    }, 4200)
}

/**
 * 读取文件尾部内容。
 *
 * @param name 文件名
 * @returns 无
 */
async function loadContent(name: string): Promise<void> {
    const current = ++contentId
    loadingContent.value = true
    error.value = null
    try {
        const data = await readLogFile(name, Number(lineSize.value))
        if (current !== contentId) {
            return
        }
        content.value = data
    } catch (caught) {
        if (current !== contentId) {
            return
        }
        content.value = null
        error.value = t('logs.loadFailed', {
            reason: describeIpcError(caught, t('common.error')),
        })
    } finally {
        if (current === contentId) {
            loadingContent.value = false
        }
    }
}

/**
 * 读取文件列表并保持选中项。
 *
 * @returns 无
 */
async function loadFiles(): Promise<void> {
    loadingFiles.value = true
    error.value = null
    try {
        const list = await listLogFiles()
        dir.value = list.dir
        files.value = list.items
        const keep =
            selected.value && list.items.some((item) => item.name === selected.value)
                ? selected.value
                : (list.items[0]?.name ?? '')
        selected.value = keep
        if (keep === '') {
            contentId += 1
            content.value = null
            loadingContent.value = false
        } else {
            await loadContent(keep)
        }
    } catch (caught) {
        files.value = []
        content.value = null
        selected.value = ''
        error.value = t('logs.loadFailed', {
            reason: describeIpcError(caught, t('common.error')),
        })
    } finally {
        loadingFiles.value = false
    }
}

/**
 * 选中文件。
 *
 * @param name 文件名
 * @returns 无
 */
function selectFile(name: string): void {
    if (name === selected.value) {
        return
    }
    selected.value = name
    void loadContent(name)
}

/**
 * 切换显示行数。
 *
 * @param value 行数档位
 * @returns 无
 */
function changeLineSize(value: string): void {
    if (value === lineSize.value) {
        return
    }
    lineSize.value = value
    if (selected.value !== '') {
        void loadContent(selected.value)
    }
}

/** 刷新。 */
function refresh(): void {
    if (busy.value) {
        return
    }
    void loadFiles()
}

/** 复制原始文本。 */
async function copyText(): Promise<void> {
    if (logText.value === '') {
        return
    }
    try {
        await navigator.clipboard.writeText(logText.value)
        showNotice(t('logs.copied'))
    } catch (caught) {
        showNotice(
            t('logs.copyFailed', {
                reason: describeIpcError(caught, t('common.error')),
            }),
            true,
        )
    }
}

/** 导出日志 zip。 */
async function exportLogs(): Promise<void> {
    if (busyAction.value) {
        return
    }
    busyAction.value = true
    try {
        const result = await exportEngineLogs()
        showNotice(t('logs.exportDone', { path: result.path, files: result.files }))
    } catch (caught) {
        showNotice(describeIpcError(caught, t('logs.exportFailed')), true)
    } finally {
        busyAction.value = false
    }
}

/** 清空日志。 */
async function clearLogs(): Promise<void> {
    if (busyAction.value) {
        return
    }
    if (!confirmClear.value) {
        confirmClear.value = true
        return
    }
    confirmClear.value = false
    busyAction.value = true
    try {
        const result = await clearEngineLogs()
        showNotice(t('logs.clearDone', { count: result.removed }))
        selected.value = ''
        content.value = null
        await loadFiles()
    } catch (caught) {
        showNotice(describeIpcError(caught, t('logs.clearFailed')), true)
    } finally {
        busyAction.value = false
    }
}

/**
 * 应用日志级别。
 *
 * @param value 级别
 * @returns 无
 */
function applyLogLevel(value: string): void {
    if (value === 'debug' || value === 'info' || value === 'warn' || value === 'error') {
        emit('change', { logLevel: value })
    }
}

/**
 * 应用保留天数。
 *
 * @param value 天数
 * @returns 无
 */
function applyRetention(value: string): void {
    const days = Number(value)
    if (Number.isInteger(days) && days >= 1 && days <= 365) {
        emit('change', { logRetentionDays: days })
    }
}

/**
 * 级别徽标文案。
 *
 * @param level 级别
 * @returns 大写级别
 */
function levelLabel(level: LogEntry['level']): string {
    return level === 'raw' ? 'LOG' : level.toUpperCase()
}

watch(
    () => props.open,
    (open) => {
        if (!open) {
            return
        }
        selected.value = ''
        content.value = null
        error.value = null
        notice.value = null
        noticeFailed.value = false
        confirmClear.value = false
        levelFilter.value = 'all'
        search.value = ''
        void loadFiles()
    },
)

onBeforeUnmount(() => {
    if (noticeTimer !== undefined) {
        window.clearTimeout(noticeTimer)
        noticeTimer = undefined
    }
})
</script>

<template>
    <PxDialog
        :open="props.open"
        :title="t('logs.title')"
        :width="1040"
        :ok-text="t('common.close')"
        :cancel-text="t('common.cancel')"
        @confirm="emit('close')"
        @cancel="emit('close')"
    >
        <div class="log-viewer">
            <div class="log-viewer__head">
                <div class="log-viewer__intro">
                    <p class="log-viewer__hint">{{ t('logs.hint') }}</p>
                    <code v-if="dir" class="log-viewer__dir px-selectable">{{ dir }}</code>
                </div>
                <div class="log-viewer__tools">
                    <PxButton size="small" :loading="busyAction" @click="exportLogs">
                        <PxIcon name="save" :size="14" />
                        {{ t('logs.export') }}
                    </PxButton>
                    <PxButton
                        size="small"
                        :danger="confirmClear"
                        :loading="busyAction"
                        @click="clearLogs"
                    >
                        <PxIcon name="trash" :size="14" />
                        {{ confirmClear ? t('logs.clearConfirm') : t('logs.clear') }}
                    </PxButton>
                    <PxIconButton
                        size="small"
                        type="text"
                        :label="t('logs.refresh')"
                        :loading="busy"
                        @click="refresh"
                    >
                        <PxIcon name="refresh" :size="16" />
                    </PxIconButton>
                    <PxIconButton
                        size="small"
                        type="text"
                        :label="t('logs.copy')"
                        :disabled="logText === ''"
                        @click="copyText"
                    >
                        <PxIcon name="list" :size="16" />
                    </PxIconButton>
                </div>
            </div>

            <!-- 日志设置：改动即回传设置草稿，由设置页统一落盘。 -->
            <div v-if="props.settings" class="log-viewer__settings">
                <span class="log-viewer__setting">
                    <span class="log-viewer__setting-label">{{ t('settings.logLevel') }}</span>
                    <PxSelect
                        :model-value="props.settings.logLevel"
                        :options="logLevelOptions"
                        size="small"
                        :max-width="120"
                        @update:model-value="applyLogLevel"
                    />
                </span>
                <span class="log-viewer__setting">
                    <span class="log-viewer__setting-label">{{
                        t('settings.logRetentionDays')
                    }}</span>
                    <PxSelect
                        :model-value="String(props.settings.logRetentionDays)"
                        :options="retentionOptions"
                        size="small"
                        :max-width="140"
                        @update:model-value="applyRetention"
                    />
                </span>
                <span class="log-viewer__setting-hint">{{ t('logs.settingHint') }}</span>
            </div>

            <p
                v-if="notice"
                class="log-viewer__notice"
                :class="{ 'log-viewer__notice--failed': noticeFailed }"
                role="status"
            >
                {{ notice }}
            </p>
            <p v-if="error" class="log-viewer__error" role="alert">{{ error }}</p>

            <PxStatePanel
                v-if="loadingFiles && files.length === 0"
                tone="loading"
                :title="t('common.loading')"
            />
            <div
                v-else-if="files.length === 0"
                class="px-empty-fill log-viewer__empty"
                role="status"
            >
                <PxEmpty :description="t('logs.empty')" />
            </div>

            <div v-else class="log-viewer__body">
                <ul v-px-scrollbar class="log-viewer__files" role="listbox">
                    <li
                        v-for="file in files"
                        :key="file.name"
                        class="log-viewer__file"
                        :class="{ 'log-viewer__file--on': file.name === selected }"
                        role="option"
                        :aria-selected="file.name === selected"
                        tabindex="0"
                        @click="selectFile(file.name)"
                        @keydown.enter.prevent="selectFile(file.name)"
                        @keydown.space.prevent="selectFile(file.name)"
                    >
                        <span class="log-viewer__file-name">{{ file.name }}</span>
                        <span class="log-viewer__file-meta">
                            <span>{{ formatBytes(file.bytes) }}</span>
                            <span>{{ new Date(file.modifiedAt).toLocaleDateString() }}</span>
                        </span>
                    </li>
                </ul>

                <div class="log-viewer__pane">
                    <!-- 可视化摘要：按级别计数，一眼看出这次日志的健康度。 -->
                    <div
                        v-if="stats.length > 0"
                        class="log-viewer__stats"
                        role="group"
                        :aria-label="t('logs.stats')"
                    >
                        <span v-for="item in stats" :key="item.level" class="log-viewer__stat">
                            <span
                                class="log-viewer__stat-label"
                                :class="`log-viewer__stat-label--${item.level}`"
                            >
                                {{ item.level.toUpperCase() }}
                            </span>
                            <span class="log-viewer__stat-bar" aria-hidden="true">
                                <span
                                    class="log-viewer__stat-fill"
                                    :class="`log-viewer__stat-fill--${item.level}`"
                                    :style="{
                                        width: `${String(Math.max(4, (item.count / maxStat) * 100))}%`,
                                    }"
                                />
                            </span>
                            <span class="log-viewer__stat-count">{{ item.count }}</span>
                        </span>
                        <span v-if="stats.length === 0" class="log-viewer__stat-empty">
                            {{ t('logs.noEntries') }}
                        </span>
                    </div>

                    <div class="log-viewer__filters">
                        <PxSelect
                            :model-value="levelFilter"
                            :options="levelFilters"
                            size="small"
                            :max-width="120"
                            @update:model-value="
                                (value: string) =>
                                    (levelFilter = value as 'all' | 'info' | 'warn' | 'error')
                            "
                        />
                        <PxInput
                            v-model="search"
                            size="small"
                            :placeholder="t('logs.searchPlaceholder')"
                        />
                        <span class="log-viewer__lines-label">{{ t('logs.lines') }}</span>
                        <PxSelect
                            :model-value="lineSize"
                            :options="lineOptions"
                            size="small"
                            :max-width="96"
                            :disabled="busy"
                            @update:model-value="changeLineSize"
                        />
                    </div>

                    <p v-if="content?.truncated" class="log-viewer__banner" role="status">
                        {{ t('logs.truncated') }}
                    </p>
                    <PxStatePanel
                        v-if="loadingContent && content === null"
                        tone="loading"
                        :title="t('common.loading')"
                    />
                    <div
                        v-else
                        ref="logContentElement"
                        v-px-scrollbar
                        class="log-viewer__content px-selectable"
                        @scroll.passive="onLogScroll"
                    >
                        <div
                            v-if="topSpacerHeight > 0"
                            class="log-line-spacer"
                            :style="{ height: `${topSpacerHeight}px` }"
                            aria-hidden="true"
                        />
                        <div
                            v-for="entry in renderedEntries"
                            :key="entry.key"
                            class="log-line"
                            :class="`log-line--${entry.level}`"
                        >
                            <span class="log-line__time">{{ entry.time }}</span>
                            <span
                                class="log-line__level"
                                :class="`log-line__level--${entry.level}`"
                            >
                                {{ levelLabel(entry.level) }}
                            </span>
                            <span class="log-line__text">
                                <span class="log-line__message">{{ entry.message }}</span>
                                <span
                                    v-if="entry.detail"
                                    class="log-line__detail"
                                    :title="entry.detail"
                                    >{{ entry.detail }}</span
                                >
                            </span>
                        </div>
                        <div
                            v-if="bottomSpacerHeight > 0"
                            class="log-line-spacer"
                            :style="{ height: `${bottomSpacerHeight}px` }"
                            aria-hidden="true"
                        />
                        <p v-if="visibleEntries.length === 0" class="log-viewer__filter-empty">
                            {{ t('logs.filterEmpty') }}
                        </p>
                        <p
                            v-else-if="visibleEntries.length > limitedEntries.length"
                            class="log-viewer__filter-empty"
                        >
                            {{
                                t('logs.renderLimit', {
                                    shown: limitedEntries.length,
                                    total: visibleEntries.length,
                                })
                            }}
                        </p>
                    </div>
                </div>
            </div>
        </div>
    </PxDialog>
</template>

<style scoped>
.log-viewer {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-12);
    min-width: 0;
}

.log-viewer__head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--px-space-8);
}

.log-viewer__intro {
    display: flex;
    min-width: 0;
    flex: 1 1 240px;
    flex-direction: column;
    gap: 2px;
}

.log-viewer__hint {
    margin: 0;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-relaxed);
}

.log-viewer__dir {
    overflow: hidden;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: 18px;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.log-viewer__tools {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--px-space-4);
}

.log-viewer__settings {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--px-space-12);
    padding: var(--px-space-8) var(--px-space-12);
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-12);
    background: var(--px-color-bg-2);
}

.log-viewer__setting {
    display: inline-flex;
    align-items: center;
    gap: var(--px-space-8);
}

.log-viewer__setting-label {
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

.log-viewer__setting-hint {
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

.log-viewer__notice,
.log-viewer__error {
    margin: 0;
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

.log-viewer__notice {
    color: var(--px-color-success-fg);
}

.log-viewer__notice--failed,
.log-viewer__error {
    color: var(--px-color-danger-fg);
}

.log-viewer__body {
    display: grid;
    height: min(58vh, 560px);
    min-height: 260px;
    grid-template-columns: minmax(160px, 220px) minmax(0, 1fr);
    gap: var(--px-space-12);
    border-block-start: 1px solid var(--px-color-border-subtle);
    padding-block-start: var(--px-space-12);
}

.log-viewer__files {
    display: flex;
    min-height: 0;
    flex-direction: column;
    gap: 2px;
    margin: 0;
    padding: 0 var(--px-space-4) 0 0;
    overflow-y: auto;
    list-style: none;
}

.log-viewer__file {
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: var(--px-space-4) var(--px-space-8);
    border: 1px solid transparent;
    border-radius: var(--px-radius-8);
    cursor: pointer;
}

.log-viewer__file:hover {
    background: color-mix(in srgb, var(--px-color-text-1) 5%, transparent);
}

.log-viewer__file:focus-visible {
    outline: 2px solid var(--px-color-brand);
    outline-offset: 1px;
}

.log-viewer__file--on {
    border-color: var(--px-color-border);
    background: var(--px-color-bg-2);
}

.log-viewer__file-name {
    overflow: hidden;
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-12);
    line-height: 18px;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.log-viewer__file-meta {
    display: flex;
    flex-wrap: wrap;
    gap: var(--px-space-8);
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: 18px;
    font-variant-numeric: tabular-nums;
}

.log-viewer__pane {
    display: flex;
    min-width: 0;
    min-height: 0;
    flex-direction: column;
    gap: var(--px-space-8);
}

.log-viewer__stats {
    display: flex;
    flex-wrap: wrap;
    gap: var(--px-space-8);
    padding: var(--px-space-8) var(--px-space-12);
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-12);
    background: var(--px-color-bg-1);
}

.log-viewer__stat {
    display: inline-flex;
    min-width: 120px;
    flex: 1 1 140px;
    align-items: center;
    gap: var(--px-space-8);
}

.log-viewer__stat-label {
    width: 42px;
    flex: 0 0 42px;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: 18px;
    font-weight: var(--px-font-weight-medium);
    letter-spacing: var(--px-tracking-wide);
}

.log-viewer__stat-label--warn {
    color: var(--px-color-warning-fg);
}

.log-viewer__stat-label--error,
.log-viewer__stat-label--fatal {
    color: var(--px-color-danger-fg);
}

.log-viewer__stat-bar {
    display: block;
    height: 6px;
    flex: 1;
    overflow: hidden;
    border-radius: var(--px-radius-full);
    background: var(--px-color-bg-3);
}

.log-viewer__stat-fill {
    display: block;
    height: 100%;
    border-radius: var(--px-radius-full);
    background: var(--px-color-text-4);
}

.log-viewer__stat-fill--info {
    background: var(--px-color-brand);
}

.log-viewer__stat-fill--warn {
    background: var(--px-color-warning);
}

.log-viewer__stat-fill--error,
.log-viewer__stat-fill--fatal {
    background: var(--px-color-danger);
}

.log-viewer__stat-count {
    width: 36px;
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    line-height: 18px;
    font-variant-numeric: tabular-nums;
    text-align: end;
}

.log-viewer__stat-empty {
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

.log-viewer__filters {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--px-space-8);
}

.log-viewer__filters :deep(.ant-input) {
    max-width: 220px;
}

.log-viewer__lines-label {
    margin-inline-start: auto;
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

.log-viewer__banner {
    margin: 0;
    padding: var(--px-space-4) var(--px-space-8);
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-8);
    background: var(--px-color-bg-2);
    color: var(--px-color-warning-fg);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

.log-viewer__empty {
    flex: 1;
    min-height: 0;
}

/* 结构化日志：一行一条，时间与级别定宽，消息占满剩余宽度。 */
.log-viewer__content {
    min-width: 0;
    flex: 1;
    padding: var(--px-space-8) var(--px-space-12);
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-12);
    background: var(--px-color-bg-2);
    overflow: auto;
    font-family: ui-monospace, 'Cascadia Mono', Consolas, 'SFMono-Regular', monospace;
    font-size: var(--px-font-size-12);
    line-height: 1.55;
}

.log-line {
    display: flex;
    align-items: center;
    box-sizing: border-box;
    height: 22px;
    line-height: 22px;
    gap: var(--px-space-8);
    overflow: hidden;
    white-space: nowrap;
}

.log-line-spacer {
    width: 100%;
    pointer-events: none;
}

.log-line:hover {
    background: color-mix(in srgb, var(--px-color-text-1) 4%, transparent);
}

.log-line__time {
    flex: 0 0 76px;
    color: var(--px-color-text-3);
    font-variant-numeric: tabular-nums;
}

.log-line__level {
    flex: 0 0 48px;
    color: var(--px-color-text-4);
    font-size: var(--px-font-size-12);
    line-height: 18px;
    font-weight: var(--px-font-weight-medium);
    letter-spacing: var(--px-tracking-wide);
}

.log-line__level--warn {
    color: var(--px-color-warning-fg);
}

.log-line__level--error,
.log-line__level--fatal {
    color: var(--px-color-danger-fg);
}

.log-line__level--debug,
.log-line__level--trace {
    color: var(--px-color-text-4);
}

.log-line__message {
    color: var(--px-color-text-1);
}

.log-line__text {
    min-width: 0;
    flex: 1 1 auto;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.log-line__detail {
    margin-inline-start: var(--px-space-8);
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-11);
    line-height: 16px;
}

.log-viewer__filter-empty {
    margin: var(--px-space-16) 0;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: 18px;
    text-align: center;
}

@media (max-width: 599px) {
    .log-viewer__body {
        height: auto;
        grid-template-columns: minmax(0, 1fr);
    }

    .log-viewer__files {
        max-height: 160px;
        padding-inline-end: 0;
    }

    .log-viewer__content {
        max-height: 360px;
    }
}
</style>
