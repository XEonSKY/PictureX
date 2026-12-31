<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { ViewerMedia } from '../../contracts'
import ViewerDetailPanel from './ViewerDetailPanel.vue'
import ViewerDetailSection from './ViewerDetailSection.vue'
import MediaStatChart from './MediaStatChart.vue'
import { formatBytes, formatDateTime } from '../../util/format'
import { t } from '../../util/i18n'

/** 播放器上报的实时统计。 */
interface VideoStats {
    /** 已解码帧数 */
    decodedFrames: number
    /** 丢帧数 */
    droppedFrames: number
    /** 缓冲超前时长（毫秒） */
    bufferedAheadMs: number
    /** 实时解码帧率 */
    fps: number
}

/**
 * 外部文件的详情面板。
 *
 * 独立查看器里的文件不一定在图库中：图库资产走 ViewerInfoPanel，
 * 这里负责文件本身的详情（大小、尺寸、时长、修改时间与路径），
 * 并在未关联图库时说明标签需要先入库。
 */
const props = withDefaults(
    defineProps<{
        /** 当前媒体 */
        media: ViewerMedia | null
        /** 画面宽（图片自然宽或视频分辨率），未知时为 0 */
        width?: number
        /** 画面高，未知时为 0 */
        height?: number
        /** 视频时长（毫秒），图片为 0 */
        durationMs?: number
        /** 封面预览地址：图片用原图，视频用抓到的帧 */
        previewUrl?: string | null
        /** 播放器实时统计；图片为 null */
        stats?: VideoStats | null
        /** 是否已关联图库资产 */
        linked?: boolean
        /** 打开来源：从标签入口进来时把标签说明放在最前面 */
        focus?: 'info' | 'tags'
    }>(),
    {
        width: 0,
        height: 0,
        durationMs: 0,
        previewUrl: null,
        stats: null,
        linked: false,
        focus: 'info',
    },
)

/** 组件事件。 */
const emit = defineEmits<{
    /** 关闭面板 */
    close: []
    /** 提取并保存封面 */
    'extract-cover': []
}>()

/** 文件名。 */
const name = computed(() => props.media?.name ?? t('viewer.noMedia'))

/** 媒体类型文案。 */
const kindText = computed(() =>
    props.media?.kind === 'video' ? t('viewer.info.kindVideo') : t('viewer.info.kindImage'),
)

/** 尺寸文案；未知时不显示。 */
const dimensionText = computed(() =>
    props.width > 0 && props.height > 0 ? `${String(props.width)} × ${String(props.height)}` : '',
)

/** 时长文案：h:mm:ss 或 m:ss。 */
const durationText = computed(() => {
    if (props.durationMs <= 0) {
        return ''
    }
    const total = Math.floor(props.durationMs / 1000)
    const hours = Math.floor(total / 3600)
    const minutes = Math.floor((total % 3600) / 60)
    const seconds = total % 60
    const pad = (value: number): string => String(value).padStart(2, '0')
    return hours > 0
        ? `${String(hours)}:${pad(minutes)}:${pad(seconds)}`
        : `${String(minutes)}:${pad(seconds)}`
})

/** 标签说明。 */
const tagsHint = computed(() =>
    props.linked ? t('viewer.info.linkedHint') : t('viewer.info.unlinkedHint'),
)

/** 预览图：优先用传入的封面帧，图片再回落到原图。 */
const previewSrc = computed(() => {
    if (props.previewUrl) {
        return props.previewUrl
    }
    return props.media?.kind === 'image' ? props.media.url : null
})

/** 容器格式：扩展名大写。 */
const containerText = computed(() => {
    const name = props.media?.name ?? ''
    const extension = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1) : ''
    return extension ? extension.toUpperCase() : ''
})

/** 采样长度：保留最近 40 个点。 */
const sampleLimit = 40
/** 实时帧率采样。 */
const fpsSamples = ref<number[]>([])
/** 缓冲时长采样（秒）。 */
const bufferSamples = ref<number[]>([])
/** 内存占用采样（MB）。 */
const memorySamples = ref<number[]>([])
/** 应用实时占用。 */
const metrics = ref({ cpuPercent: 0, memoryMb: 0 })
/** 统计是否已复制。 */
const copied = ref(false)
/** 占用推送的取消订阅函数。 */
let stopMetricsWatch: (() => void) | null = null
/** 复制提示的复位定时器。 */
let copiedTimer: ReturnType<typeof setTimeout> | null = null

/**
 * 把最新值推进采样数组，超出长度丢弃最旧的。
 *
 * @param target 采样数组
 * @param value 最新值
 * @returns 无
 */
function pushSample(target: number[], value: number): void {
    target.push(value)
    if (target.length > sampleLimit) {
        target.shift()
    }
}

watch(
    () => props.stats,
    (stats) => {
        if (!stats) {
            fpsSamples.value = []
            bufferSamples.value = []
            return
        }
        pushSample(fpsSamples.value, stats.fps)
        pushSample(bufferSamples.value, stats.bufferedAheadMs / 1000)
    },
    { deep: true },
)

/**
 * 收到一帧应用占用并记入采样。
 *
 * @param sample CPU 百分比与内存 MB
 * @returns 无
 */
function applyMetricsSample(sample: { cpuPercent: number; memoryMb: number }): void {
    metrics.value = sample
    pushSample(memorySamples.value, sample.memoryMb)
}

onMounted(() => {
    // 无条件订阅：props.stats 可能初始为 null、稍后才出现（视频探测完成），
    // 之前 `if (!props.stats) return` 会导致之后永不订阅、CPU/内存恒为 0（UI-13）。
    stopMetricsWatch =
        typeof window !== 'undefined' && window.picturex?.app?.watchMetrics
            ? window.picturex.app.watchMetrics(applyMetricsSample)
            : null
})

onBeforeUnmount(() => {
    if (stopMetricsWatch !== null) {
        stopMetricsWatch()
        stopMetricsWatch = null
    }
    if (copiedTimer !== null) {
        clearTimeout(copiedTimer)
        copiedTimer = null
    }
})

/** 缓冲时长文本（秒）。 */
const bufferedText = computed(() => {
    const ms = props.stats?.bufferedAheadMs ?? 0
    return ms > 0 ? (ms / 1000).toFixed(1) + ' s' : '—'
})

/** 丢帧文本。 */
const droppedText = computed(() => {
    const dropped = props.stats?.droppedFrames ?? 0
    const decoded = props.stats?.decodedFrames ?? 0
    return String(dropped) + ' / ' + String(decoded)
})

/**
 * 复制一份纯文本统计，便于贴到反馈里。
 *
 * @returns 无
 */
async function copyStats(): Promise<void> {
    if (typeof navigator === 'undefined' || !navigator.clipboard) {
        return
    }
    const lines = [
        t('viewer.info.filename') + ': ' + (props.media?.name ?? ''),
        t('viewer.info.size') +
            ': ' +
            (props.media?.size != null ? formatBytes(props.media.size) : '—'),
        t('viewer.info.dimensions') + ': ' + dimensionText.value,
        t('viewer.info.duration') + ': ' + durationText.value,
        t('viewer.info.container') + ': ' + containerText.value,
        t('viewer.info.bitrate') + ': ' + bitrateText.value,
        t('viewer.stats.fps') + ': ' + (props.stats?.fps ?? 0).toFixed(1) + ' fps',
        t('viewer.stats.decoded') + ': ' + String(props.stats?.decodedFrames ?? 0),
        t('viewer.stats.dropped') + ': ' + droppedText.value,
        t('viewer.stats.buffered') + ': ' + bufferedText.value,
        t('viewer.stats.memory') + ': ' + String(metrics.value.memoryMb) + ' MB',
        t('viewer.stats.cpu') + ': ' + String(metrics.value.cpuPercent) + ' %',
    ]
    try {
        await navigator.clipboard.writeText(lines.join('\n'))
        copied.value = true
        if (copiedTimer !== null) {
            clearTimeout(copiedTimer)
        }
        copiedTimer = setTimeout(() => {
            copied.value = false
            copiedTimer = null
        }, 1600)
    } catch {
        // 剪贴板不可用时保持静默，用户仍可读面板上的数据。
    }
}

/** 平均码率：字节数 × 8 ÷ 秒数，换算成 Mbps。 */
const bitrateText = computed(() => {
    const bytes = props.media?.size ?? 0
    if (bytes <= 0 || props.durationMs <= 0) {
        return ''
    }
    const mbps = (bytes * 8) / (props.durationMs / 1000) / 1_000_000
    return `${mbps.toFixed(2)} Mbps`
})
</script>

<template>
    <ViewerDetailPanel
        media
        :title="t('viewer.info')"
        :subtitle="name"
        :close-label="t('common.close')"
        @close="emit('close')"
    >
        <template #preview>
            <div class="file-info__preview">
                <img v-if="previewSrc" :src="previewSrc" alt="" />
                <span v-else class="file-info__badge">{{ t('viewer.info.kindVideo') }}</span>
            </div>
        </template>

        <button
            v-if="previewSrc"
            type="button"
            class="file-info__extract"
            @click="emit('extract-cover')"
        >
            {{ t('viewer.info.extractCover') }}
        </button>

        <p v-if="props.focus === 'tags'" class="file-info__hint file-info__hint--lead">
            {{ tagsHint }}
        </p>

        <ViewerDetailSection media :title="t('viewer.info.basic')">
            <dl class="file-info__list">
                <div class="file-info__row">
                    <dt>{{ t('viewer.info.filename') }}</dt>
                    <dd :title="name">{{ name }}</dd>
                </div>
                <div class="file-info__row">
                    <dt>{{ t('viewer.info.kind') }}</dt>
                    <dd>{{ kindText }}</dd>
                </div>
                <div v-if="props.media?.size != null" class="file-info__row">
                    <dt>{{ t('viewer.info.size') }}</dt>
                    <dd>{{ formatBytes(props.media.size) }}</dd>
                </div>
                <div v-if="dimensionText" class="file-info__row">
                    <dt>{{ t('viewer.info.dimensions') }}</dt>
                    <dd>{{ dimensionText }}</dd>
                </div>
                <div v-if="durationText" class="file-info__row">
                    <dt>{{ t('viewer.info.duration') }}</dt>
                    <dd>{{ durationText }}</dd>
                </div>
                <div v-if="containerText" class="file-info__row">
                    <dt>{{ t('viewer.info.container') }}</dt>
                    <dd>{{ containerText }}</dd>
                </div>
                <div v-if="bitrateText" class="file-info__row">
                    <dt>{{ t('viewer.info.bitrate') }}</dt>
                    <dd>{{ bitrateText }}</dd>
                </div>
                <div class="file-info__row">
                    <dt>{{ t('viewer.info.modified') }}</dt>
                    <dd>{{ formatDateTime(props.media?.modifiedAt) }}</dd>
                </div>
            </dl>
        </ViewerDetailSection>

        <ViewerDetailSection v-if="props.stats" media :title="t('viewer.stats.title')">
            <template #actions>
                <button type="button" class="file-info__copy" @click="copyStats">
                    {{ copied ? t('viewer.stats.copied') : t('viewer.stats.copy') }}
                </button>
            </template>
            <dl class="file-info__list">
                <div class="file-info__row">
                    <dt>{{ t('viewer.stats.fps') }}</dt>
                    <dd>{{ props.stats.fps.toFixed(1) }} fps</dd>
                </div>
                <div class="file-info__row">
                    <dt>{{ t('viewer.stats.decoded') }}</dt>
                    <dd>{{ props.stats.decodedFrames }}</dd>
                </div>
                <div class="file-info__row">
                    <dt>{{ t('viewer.stats.dropped') }}</dt>
                    <dd>{{ droppedText }}</dd>
                </div>
                <div class="file-info__row">
                    <dt>{{ t('viewer.stats.buffered') }}</dt>
                    <dd>{{ bufferedText }}</dd>
                </div>
                <div class="file-info__row">
                    <dt>{{ t('viewer.stats.memory') }}</dt>
                    <dd>{{ metrics.memoryMb }} MB</dd>
                </div>
                <div class="file-info__row">
                    <dt>{{ t('viewer.stats.cpu') }}</dt>
                    <dd>{{ metrics.cpuPercent }} %</dd>
                </div>
            </dl>
            <MediaStatChart
                :label="t('viewer.stats.chartFps')"
                :values="fpsSamples"
                unit="fps"
                :digits="1"
            />
            <MediaStatChart
                :label="t('viewer.stats.chartBuffer')"
                :values="bufferSamples"
                unit="s"
                :digits="1"
            />
            <MediaStatChart
                :label="t('viewer.stats.chartMemory')"
                :values="memorySamples"
                unit="MB"
            />
        </ViewerDetailSection>

        <ViewerDetailSection media :title="t('viewer.info.source')">
            <p class="file-info__path px-selectable" :title="props.media?.path ?? ''">
                {{ props.media?.path ?? '—' }}
            </p>
        </ViewerDetailSection>

        <p v-if="props.focus !== 'tags'" class="file-info__hint">{{ tagsHint }}</p>
    </ViewerDetailPanel>
</template>

<style scoped>
.file-info__preview {
    display: flex;
    width: 72px;
    height: 72px;
    flex: 0 0 auto;
    align-items: center;
    justify-content: center;
    overflow: hidden;
    border: 1px solid var(--px-color-media-line-strong);
    border-radius: var(--px-radius-16);
    background: var(--px-color-media-fill);
}

.file-info__preview img {
    width: 100%;
    height: 100%;
    object-fit: cover;
}

.file-info__badge {
    color: var(--px-color-media-ink-2);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

.file-info__copy {
    height: var(--px-space-24);
    padding: 0 var(--px-space-8);
    border: 1px solid var(--px-color-media-line-strong);
    border-radius: var(--px-radius-full);
    background: transparent;
    color: var(--px-color-media-ink-2);
    font-family: inherit;
    font-size: var(--px-font-size-12);
    line-height: 18px;
    cursor: pointer;
}

.file-info__copy:hover {
    background: var(--px-color-media-fill-hover);
    color: var(--px-color-media-ink-1);
}

.file-info__list {
    display: flex;
    margin: 0;
    flex-direction: column;
}

.file-info__row {
    display: grid;
    grid-template-columns: 84px minmax(0, 1fr);
    align-items: start;
    gap: var(--px-space-12);
    padding-block: 7px;
    border-bottom: 1px solid var(--px-color-media-line-subtle);
}

.file-info__row:last-child {
    padding-block-end: 0;
    border-bottom: 0;
}

.file-info__row:first-child {
    padding-block-start: 0;
}

.file-info__row dt {
    color: var(--px-color-media-ink-2);
    font-size: var(--px-font-size-12);
    line-height: 20px;
}

.file-info__row dd {
    min-width: 0;
    margin: 0;
    overflow: hidden;
    color: var(--px-color-media-ink-1);
    font-size: var(--px-font-size-12);
    line-height: 20px;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.file-info__path {
    margin: 0;
    color: var(--px-color-media-ink-2);
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-normal);
    word-break: break-all;
}

.file-info__extract {
    height: var(--px-control-h-sm);
    padding: 0 var(--px-space-12);
    border: 1px solid var(--px-color-media-line-strong);
    border-radius: var(--px-radius-full);
    background: transparent;
    color: var(--px-color-media-ink-1);
    font-family: inherit;
    font-size: var(--px-font-size-12);
    line-height: 18px;
    cursor: pointer;
    transition: background var(--px-motion-fast) var(--px-ease-standard);
}

.file-info__extract:hover {
    background: var(--px-color-media-fill-hover);
}

.file-info__extract:focus-visible {
    outline: none;
    box-shadow: var(--px-focus-ring);
}

.file-info__hint {
    margin: 0;
    color: var(--px-color-media-ink-3);
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-normal);
}

.file-info__hint--lead {
    color: var(--px-color-media-ink-2);
}
</style>
