<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import PxButton from '../design-system/components/PxButton.vue'
import PxIcon from '../design-system/components/PxIcon.vue'
import PxIconButton from '../design-system/components/PxIconButton.vue'
import PxProgress from '../design-system/components/PxProgress.vue'
import PxSelect from '../design-system/components/PxSelect.vue'
import PxSlider from '../design-system/components/PxSlider.vue'
import PxTooltip from '../design-system/components/PxTooltip.vue'
import { t } from '../util/i18n'
import { matchesBinding } from '../util/keybindings'
import { usePreferences } from '../util/preferences'
import { formatClock } from '../util/video/time'
import { useVideoFramePreview } from '../util/video/use-video-frame-preview'
import { useVideoMediaSession } from '../util/video/use-video-media-session'
import { useVideoPlayback } from '../util/video/use-video-playback'
import { useVideoSession } from '../util/video/use-video-session'
import { useVideoStats } from '../util/video/use-video-stats'
import { useVideoTimeline } from '../util/video/use-video-timeline'
import { useWindowFullscreen } from '../util/viewer/fullscreen'

/** 组件属性。 */
const props = defineProps<{
    /** 相册 ID */
    albumId: number
    /** 资产序号 */
    seq: number
    /** 原文件地址，直出模式下作为后备来源 */
    originalUrl?: string | null
    /**
     * 直出地址：外部文件由渲染层直接给出可播放地址时传入。
     *
     * 传入后跳过引擎的播放准备与转码轮询，控件与键盘行为完全一致。
     */
    directUrl?: string | null
    /** 系统媒体控制里显示的标题；省略时用「视频」兜底 */
    title?: string
    /** 为窗口顶栏让出上下安全区：独立查看器贴边时使用 */
    safeArea?: boolean
    /** 控件条贴近窗口底沿：独立查看器使用 */
    edgeControls?: boolean
    /** 全屏沉浸：媒体铺满，去掉圆角与投影 */
    immersive?: boolean
}>()

/** 组件事件。 */
const emit = defineEmits<{
    /** 元数据就绪：画面尺寸与时长，供详情面板使用 */
    metadata: [info: { width: number; height: number; durationMs: number }]
    /** 封面帧（data URL）；取不到时发 null */
    frame: [url: string | null]
    /** 实时播放统计：解码帧、丢帧、缓冲与帧率 */
    stats: [
        stats: {
            decodedFrames: number
            droppedFrames: number
            bufferedAheadMs: number
            fps: number
        },
    ]
}>()

/** 控件条自动淡出的空闲时长。 */
const idleHideMs = 2500
/** 方向键快进步长（秒）。 */
const seekStepSeconds = 5
/** 音量滑块步长。 */
const volumeStep = 0.05

const videoEl = ref<HTMLVideoElement | null>(null)
const trackEl = ref<HTMLElement | null>(null)
/** 当前播放位置（毫秒）。 */
const currentMs = ref(0)
/** 已缓冲到的位置（毫秒）。 */
const bufferedMs = ref(0)
/** 视频总时长（毫秒）。 */
const durationMs = ref(0)
/** 首帧是否已经解码：未解码前 video 只有 300×150 的默认尺寸，先隐藏避免画面缩成小黑块。 */
const frameReady = ref(false)

/** 渲染层共享偏好：视频是否默认静音由设置页控制，只在打开时读取一次。 */
const { videoMutedByDefault, keybindings } = usePreferences()

const albumId = computed(() => props.albumId)
const seq = computed(() => props.seq)
const originalUrl = computed(() => props.originalUrl)
const directUrl = computed(() => props.directUrl)
const title = computed(() => props.title)

/** 来源就绪后的自动播放钩子；播放控制初始化后接管。 */
let autoPlay: () => void = () => undefined

const { status, playback, sourceUrl, progress, errorText, ready, prepare, retry, cancel } =
    useVideoSession({
        albumId,
        seq,
        directUrl,
        originalUrl,
        durationMs,
        frameReady,
        onReady: () => {
            autoPlay()
        },
    })

const {
    playing,
    volume,
    muted,
    rate,
    loop,
    buffering,
    attemptAutoplay,
    togglePlay,
    seekBy,
    seekToRatio,
    stepFrame,
    adjustVolume,
    setVolumePercent,
    toggleMute,
    toggleLoop,
    applyRate,
    applyElementState,
    startHold,
    stopHold,
    onHoldKeyup,
} = useVideoPlayback({
    videoEl,
    ready,
    currentMs,
    defaultMuted: videoMutedByDefault.value,
})

autoPlay = () => {
    void attemptAutoplay()
}

const { coverFrame, sampleStats, resetStats, handleLoadedData, handleLoadedMetadata } =
    useVideoStats({
        videoEl,
        durationMs,
        frameReady,
        onStats: (value) => {
            emit('stats', value)
        },
        onMetadata: (info) => {
            emit('metadata', info)
        },
    })

const { syncMetadata, syncPlaybackState, syncPosition } = useVideoMediaSession({
    videoEl,
    title,
    coverFrame,
    currentMs,
    durationMs,
    rate,
    seekBy,
})

const {
    frameUrl,
    spriteStyle,
    schedule: scheduleFrame,
} = useVideoFramePreview({
    albumId,
    seq,
    directUrl,
    durationMs,
})

const {
    hoverRatio,
    playedWidth,
    bufferedWidth,
    hoverWidth,
    start: startTimeline,
    stop: stopTimeline,
    onTrackPointerDown,
    onTrackPointerMove,
    onTrackPointerLeave,
    onTrackPointerUp,
} = useVideoTimeline({
    videoEl,
    trackEl,
    ready,
    currentMs,
    bufferedMs,
    durationMs,
    seekToRatio,
    onHoverChange: scheduleFrame,
    onTick: (now) => {
        syncPosition(now)
        sampleStats(now)
    },
})

/** 速度选项。 */
const speedOptions = ['0.5', '1', '1.25', '1.5', '2'].map((value) => ({
    label: value + '×',
    value,
}))

const durationForUi = computed(() => (durationMs.value > 0 ? durationMs.value : 0))

/** 转码剩余时间文案；没有可靠估计时返回空字符串。 */
const etaText = computed(() => {
    const etaMs = playback.value?.etaMs ?? null
    if (etaMs === null || etaMs <= 0) {
        return ''
    }
    return t('video.eta', { seconds: Math.ceil(etaMs / 1000) })
})

/** 转码排队位置文案；未在排队时返回空字符串。 */
const queuedText = computed(() => {
    const position = playback.value?.queuePosition ?? 0
    return position > 0 ? t('video.queuedPosition', { position }) : ''
})

/** 窗口全屏：查看器与独立窗口共用同一条路径。 */
const { toggle: toggleFullscreen } = useWindowFullscreen()

/** 控件条可见性：指针静止 2.5 秒后淡出。 */
const controlsVisible = ref(true)
/** 空闲淡出定时器。 */
let idleTimer: ReturnType<typeof setTimeout> | null = null

/**
 * 指针或焦点活动时恢复控件条并重置空闲计时。
 *
 * @returns 无
 */
function wakeControls(): void {
    controlsVisible.value = true
    if (idleTimer !== null) {
        clearTimeout(idleTimer)
    }
    idleTimer = setTimeout(() => {
        controlsVisible.value = false
        idleTimer = null
    }, idleHideMs)
}

/**
 * 键盘操作；返回 true 表示事件已被播放器消费。
 *
 * 查看器的 ←/→ 是切换上一张/下一张，视频就绪后这里显式接管为前后 5 秒快进。
 *
 * @param event 键盘事件
 * @returns 是否已处理
 */
function handleKey(event: KeyboardEvent): boolean {
    if (!ready.value) {
        return false
    }
    const overrides = keybindings.value.overrides
    if (matchesBinding(event, 'video.togglePlay', overrides)) {
        togglePlay()
        return true
    }
    if (matchesBinding(event, 'video.seekBack', overrides)) {
        // 首次按下跳一步并进入按住模式；重复事件交给连发定时器，避免双重加速。
        if (!event.repeat) {
            seekBy(-seekStepSeconds)
            startHold(-1)
        }
        return true
    }
    if (matchesBinding(event, 'video.seekForward', overrides)) {
        if (!event.repeat) {
            seekBy(seekStepSeconds)
            startHold(1)
        }
        return true
    }
    if (event.key === 'ArrowUp') {
        adjustVolume(volumeStep)
        return true
    }
    if (event.key === 'ArrowDown') {
        adjustVolume(-volumeStep)
        return true
    }
    if (matchesBinding(event, 'video.mute', overrides)) {
        toggleMute()
        return true
    }
    if (matchesBinding(event, 'video.stepBack', overrides)) {
        stepFrame(-1)
        return true
    }
    if (matchesBinding(event, 'video.stepForward', overrides)) {
        stepFrame(1)
        return true
    }
    if (event.key === 'f' || event.key === 'F') {
        void toggleFullscreen()
        return true
    }
    return false
}

/**
 * 组件内键盘处理：消费后阻止默认滚动与查看器快捷键。
 *
 * @param event 键盘事件
 * @returns 无
 */
function onKeydown(event: KeyboardEvent): void {
    if (event.metaKey || event.ctrlKey || event.altKey) {
        return
    }
    if (handleKey(event)) {
        event.preventDefault()
        event.stopPropagation()
    }
}

/**
 * 切换缓冲提示。
 *
 * @param active 是否正在缓冲
 * @returns 无
 */
function onBuffering(active: boolean): void {
    buffering.value = active
}

/**
 * 播放结束：回到暂停外观。
 *
 * @returns 无
 */
function onEnded(): void {
    playing.value = false
    stopTimeline()
}

/**
 * 播放开始时同步状态。
 *
 * @returns 无
 */
function onPlay(): void {
    playing.value = true
    syncPlaybackState('playing')
    startTimeline()
}

/**
 * 暂停时同步状态。
 *
 * @returns 无
 */
function onPause(): void {
    playing.value = false
    stopTimeline()
    syncTimelineOnce()
    syncPlaybackState('paused')
}

/**
 * 暂停/拖动定位时单次同步时间轴数值，不依赖持续 rAF。
 *
 * @returns 无
 */
function syncTimelineOnce(): void {
    const element = videoEl.value
    if (!element) {
        return
    }
    currentMs.value = element.currentTime * 1000
    const buffered = element.buffered
    bufferedMs.value = buffered.length > 0 ? buffered.end(buffered.length - 1) * 1000 : 0
    if (Number.isFinite(element.duration)) {
        durationMs.value = element.duration * 1000
    }
}

/**
 * 首帧可读后抓一张封面，并同步给详情面板与系统媒体控制。
 *
 * @returns 无
 */
function onLoadedData(): void {
    emit('frame', handleLoadedData())
    syncMetadata()
}

/**
 * 元数据就绪后同步时长、音量、速度与循环状态。
 *
 * @returns 无
 */
function onLoadedMetadata(): void {
    applyElementState()
    handleLoadedMetadata()
}

/**
 * 媒体解码失败：给出明确错误，不允许停在黑屏。
 *
 * @returns 无
 */
function onMediaError(): void {
    const element = videoEl.value
    const code = element?.error?.code ?? 0
    status.value = 'error'
    errorText.value = t('video.failed') + ' (code ' + String(code) + ')'
}

/**
 * 预览画面加载失败：撤掉预览图，只留时间文字。
 *
 * @returns 无
 */
function clearFrame(): void {
    frameUrl.value = null
}

watch(
    () => [props.albumId, props.seq, props.directUrl] as const,
    () => {
        playing.value = false
        stopTimeline()
        currentMs.value = 0
        bufferedMs.value = 0
        hoverRatio.value = null
        resetStats()
        scheduleFrame(null)
        void prepare()
    },
)

onMounted(() => {
    wakeControls()
    window.addEventListener('keyup', onHoldKeyup)
    window.addEventListener('blur', stopHold)
    void prepare()
})

onBeforeUnmount(() => {
    stopHold()
    window.removeEventListener('keyup', onHoldKeyup)
    window.removeEventListener('blur', stopHold)
    if (idleTimer !== null) {
        clearTimeout(idleTimer)
        idleTimer = null
    }
    const element = videoEl.value
    if (element) {
        element.pause()
        element.removeAttribute('src')
        element.load()
    }
})

defineExpose({ handleKey })
</script>

<template>
    <div
        class="video-player"
        :class="{
            'video-player--safe-area': props.safeArea,
            'video-player--edge-controls': props.edgeControls,
            'video-player--immersive': props.immersive,
        }"
        tabindex="0"
        :aria-label="t('video.play')"
        @pointermove="wakeControls"
        @pointerdown="wakeControls"
        @focusin="wakeControls"
        @keydown="onKeydown"
    >
        <!-- 画面层：与查看器图片同一个媒体盒，不产生铺满窗口的合成表面。 -->
        <div class="video-player__stage">
            <video
                v-if="sourceUrl"
                ref="videoEl"
                class="video-player__media"
                :class="{ 'video-player__media--pending': !frameReady }"
                :src="sourceUrl"
                crossorigin="anonymous"
                playsinline
                preload="metadata"
                :loop="loop"
                @loadedmetadata="onLoadedMetadata"
                @loadeddata="onLoadedData"
                @play="onPlay"
                @pause="onPause"
                @waiting="onBuffering(true)"
                @playing="onBuffering(false)"
                @canplay="onBuffering(false)"
                @ended="onEnded"
                @seeked="syncTimelineOnce"
                @timeupdate="syncTimelineOnce"
                @error="onMediaError"
            />
        </div>

        <!-- 状态层：加载/转码/失败/缓冲，压住画面但不参与布局。 -->
        <div v-if="status !== 'ready'" class="video-player__state" role="status">
            <template v-if="status === 'error' || status === 'cancelled'">
                <p class="video-player__state-title">
                    {{ status === 'cancelled' ? t('video.cancelled') : t('video.failed') }}
                </p>
                <p
                    v-if="status === 'error' && errorText"
                    class="video-player__state-detail px-selectable"
                >
                    {{ errorText }}
                </p>
                <PxButton size="small" @click="retry">{{ t('common.retry') }}</PxButton>
            </template>
            <template v-else>
                <p class="video-player__state-title">
                    {{
                        queuedText !== ''
                            ? queuedText
                            : status === 'preparing'
                              ? t('video.preparingWithPercent', {
                                    percent: Math.round(progress * 100),
                                })
                              : t('video.preparing')
                    }}
                </p>
                <PxProgress
                    class="video-player__state-progress"
                    :percent="Math.round(progress * 100)"
                    :show-info="false"
                    status="active"
                />
                <p v-if="etaText" class="video-player__state-detail">{{ etaText }}</p>
                <PxButton v-if="status === 'preparing'" size="small" @click="cancel">
                    {{ t('video.cancel') }}
                </PxButton>
            </template>
        </div>

        <p v-if="buffering && status === 'ready'" class="video-player__buffering">
            {{ t('video.buffering') }}
        </p>

        <div
            v-if="status === 'ready'"
            class="video-player__controls"
            :class="{ 'video-player__controls--hidden': !controlsVisible }"
        >
            <div class="video-player__panel">
                <div
                    ref="trackEl"
                    class="video-player__track"
                    role="slider"
                    :aria-label="t('video.seek')"
                    :aria-valuemin="0"
                    :aria-valuemax="Math.round(durationForUi)"
                    :aria-valuenow="Math.round(currentMs)"
                    :aria-valuetext="formatClock(currentMs) + ' / ' + formatClock(durationForUi)"
                    aria-orientation="horizontal"
                    tabindex="0"
                    @pointerdown="onTrackPointerDown"
                    @pointermove="onTrackPointerMove"
                    @pointerup="onTrackPointerUp"
                    @pointerleave="onTrackPointerLeave"
                >
                    <span class="video-player__buffered" :style="{ width: bufferedWidth }" />
                    <span class="video-player__played" :style="{ width: playedWidth }" />
                    <span class="video-player__handle" :style="{ left: playedWidth }" />
                    <span
                        v-if="hoverRatio !== null"
                        class="video-player__preview"
                        :style="{ left: hoverWidth }"
                    >
                        <span
                            v-if="spriteStyle"
                            class="video-player__preview-frame video-player__preview-frame--sprite"
                            :style="spriteStyle"
                            aria-hidden="true"
                        />
                        <img
                            v-else-if="frameUrl"
                            class="video-player__preview-frame"
                            :src="frameUrl"
                            alt=""
                            @error="clearFrame"
                        />
                        <span class="video-player__preview-time">
                            {{ formatClock(hoverRatio * durationForUi) }}
                        </span>
                    </span>
                </div>

                <div class="video-player__row">
                    <PxIconButton
                        class="video-player__button video-player__button--play"
                        type="text"
                        size="small"
                        :label="playing ? t('video.pause') : t('video.play')"
                        placement="top"
                        @click="togglePlay"
                    >
                        <svg
                            v-if="playing"
                            viewBox="0 0 16 16"
                            width="14"
                            height="14"
                            fill="currentColor"
                            aria-hidden="true"
                        >
                            <rect x="4" y="3" width="3" height="10" rx="1" />
                            <rect x="9" y="3" width="3" height="10" rx="1" />
                        </svg>
                        <svg
                            v-else
                            viewBox="0 0 16 16"
                            width="14"
                            height="14"
                            fill="currentColor"
                            aria-hidden="true"
                        >
                            <path d="M5.5 3.2v9.6L13 8z" />
                        </svg>
                    </PxIconButton>

                    <span class="video-player__time">
                        {{ formatClock(currentMs) }} / {{ formatClock(durationForUi) }}
                    </span>

                    <PxIconButton
                        class="video-player__button"
                        :class="{ 'video-player__button--on': loop }"
                        type="text"
                        size="small"
                        :label="t('video.loop')"
                        placement="top"
                        :aria-pressed="loop"
                        @click="toggleLoop"
                    >
                        <svg
                            viewBox="0 0 16 16"
                            width="16"
                            height="16"
                            fill="none"
                            stroke="currentColor"
                            stroke-width="1.4"
                            stroke-linecap="round"
                            stroke-linejoin="round"
                            aria-hidden="true"
                        >
                            <path d="M3 7V6a2 2 0 0 1 2-2h6.5" />
                            <path d="M9.5 2 12 4 9.5 6" />
                            <path d="M13 9v1a2 2 0 0 1-2 2H4.5" />
                            <path d="M6.5 14 4 12l2.5-2" />
                        </svg>
                    </PxIconButton>

                    <div class="video-player__volume">
                        <PxIconButton
                            class="video-player__button"
                            type="text"
                            size="small"
                            :label="muted ? t('video.unmute') : t('video.mute')"
                            placement="top"
                            @click="toggleMute"
                        >
                            <svg
                                viewBox="0 0 16 16"
                                width="16"
                                height="16"
                                fill="none"
                                stroke="currentColor"
                                stroke-width="1.4"
                                stroke-linecap="round"
                                stroke-linejoin="round"
                                aria-hidden="true"
                            >
                                <path d="M3.5 6h2L8 3.5v9L5.5 10h-2z" />
                                <template v-if="muted">
                                    <path d="M11 6.2 13.8 9" />
                                    <path d="M13.8 6.2 11 9" />
                                </template>
                                <template v-else>
                                    <path d="M10.6 6a2.8 2.8 0 0 1 0 4" />
                                    <path d="M12.3 4.3a5.2 5.2 0 0 1 0 7.4" />
                                </template>
                            </svg>
                        </PxIconButton>
                        <PxSlider
                            class="video-player__volume-slider"
                            :model-value="Math.round(volume * 100)"
                            :min="0"
                            :max="100"
                            :step="5"
                            :aria-label="t('video.volume')"
                            @update:model-value="setVolumePercent"
                        />
                    </div>

                    <span class="video-player__spacer" />

                    <PxTooltip :title="t('video.speed')" placement="top">
                        <PxSelect
                            class="video-player__speed"
                            :model-value="rate"
                            :options="speedOptions"
                            size="small"
                            @update:model-value="applyRate"
                        />
                    </PxTooltip>
                    <PxIconButton
                        class="video-player__button"
                        type="text"
                        size="small"
                        :label="t('video.frameBack')"
                        placement="top"
                        @click="stepFrame(-1)"
                    >
                        <PxIcon name="back" :size="16" />
                    </PxIconButton>
                    <PxIconButton
                        class="video-player__button"
                        type="text"
                        size="small"
                        :label="t('video.frameForward')"
                        placement="top"
                        @click="stepFrame(1)"
                    >
                        <PxIcon name="next" :size="16" />
                    </PxIconButton>
                    <PxIconButton
                        class="video-player__button"
                        type="text"
                        size="small"
                        :label="t('video.fullscreen')"
                        placement="top"
                        @click="toggleFullscreen"
                    >
                        <PxIcon name="fullscreen" :size="16" />
                    </PxIconButton>
                </div>
            </div>
        </div>
    </div>
</template>

<style scoped>
/*
 * 播放器根层只是舞台的填充块，不参与画面布局。
 *
 * 这里刻意不用 transform / filter / will-change / backdrop-filter：
 * 这些属性会把播放器提升成独立合成层，而查看器顶栏的窗口拖动区
 * （-webkit-app-region: drag）必须由绘制在最上面的一层声明才生效。
 * 播放器永不声明 drag，也永不带遮挡拖动区的合成上下文。
 */
.video-player {
    position: relative;
    width: 100%;
    height: 100%;
    outline: none;
    -webkit-app-region: no-drag;
}

/* 画面层：媒体盒居中，尺寸规则与查看器里的图片完全一致。 */
/* 独立查看器：为窗口顶栏让出上下安全区，画面不进入拖动区。 */
.video-player--safe-area .video-player__stage {
    inset: calc(var(--px-space-40) + var(--px-space-16)) 0;
}

.video-player__stage {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
}

.video-player__media {
    max-width: 100%;
    max-height: 100%;
    width: auto;
    height: auto;
    border-radius: var(--px-radius-12);
    background: var(--px-color-media-stage-deep);
    object-fit: contain;
    /* 与查看器里的图片同一层浮起高度；控件条保持扁平无投影。 */
    box-shadow: var(--px-color-media-shadow-3);
}

/* 首帧未解码时 video 会退回默认 300×150：先隐藏，等 loadeddata 再连同阴影一起出现。 */
.video-player__media--pending {
    visibility: hidden;
}

.video-player__state {
    position: absolute;
    display: flex;
    flex-direction: column;
    max-width: min(360px, calc(100% - var(--px-space-32)));
    align-items: center;
    gap: var(--px-space-8);
    padding: var(--px-space-16) var(--px-space-24);
    border: 1px solid var(--px-color-media-line-strong);
    border-radius: var(--px-radius-16);
    background: var(--px-color-media-panel-strong);
    color: var(--px-color-text-on-accent);
    text-align: center;
    backdrop-filter: blur(var(--px-media-blur-base)) saturate(var(--px-media-saturate));
}

.video-player__state-title {
    margin: 0;
    font-size: var(--px-font-size-14);
    line-height: 20px;
}

.video-player__state-detail {
    margin: 0;
    color: var(--px-color-media-ink-2);
    font-size: var(--px-font-size-12);
    line-height: 18px;
    word-break: break-word;
}

.video-player__state-progress {
    width: 100%;
}

.video-player__buffering {
    position: absolute;
    top: var(--px-space-16);
    margin: 0;
    padding: var(--px-space-4) var(--px-space-12);
    border-radius: var(--px-radius-16);
    background: var(--px-color-media-panel-soft);
    color: var(--px-color-text-on-accent);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

/*
 * 控件条：浮在画面下沿的一块玻璃面板，而不是贴满宽度的页脚。
 * 查看器左右各有一条 56px 翻页热区（z-index 2），控件必须压在它之上。
 */
.video-player__controls {
    position: absolute;
    z-index: 7;
    bottom: var(--px-space-16);
    left: 50%;
    width: min(720px, calc(100% - var(--px-space-32)));
    transform: translateX(-50%);
    transition:
        opacity var(--px-motion-base) var(--px-ease-standard),
        transform var(--px-motion-base) var(--px-ease-standard);
}

.video-player__controls--hidden {
    opacity: 0;
    pointer-events: none;
    transform: translate(-50%, var(--px-space-8));
}

/* 全屏沉浸：媒体铺满，去掉圆角与投影；控件条随之上移。 */
.video-player--immersive .video-player__media {
    width: 100%;
    height: 100%;
    border-radius: 0;
    box-shadow: none;
}

.video-player--immersive .video-player__controls {
    bottom: var(--px-space-24);
}

/* 独立查看器：控件条更贴近窗口底沿（同时全屏时以这条为准）。 */
.video-player--edge-controls .video-player__controls {
    bottom: var(--px-space-12);
}

.video-player__panel {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-4);
    padding: var(--px-space-8) var(--px-space-12) var(--px-space-4);
    border: 1px solid var(--px-color-media-line-strong);
    border-radius: var(--px-radius-16);
    background: var(--px-color-media-panel-strong);
    box-shadow:
        var(--px-color-media-shadow-3),
        inset 0 1px 0 var(--px-color-media-fill-soft);
    backdrop-filter: blur(var(--px-media-blur-thick)) saturate(var(--px-media-saturate));
    -webkit-backdrop-filter: blur(var(--px-media-blur-thick)) saturate(var(--px-media-saturate));
}

.video-player__track {
    position: relative;
    display: block;
    height: 4px;
    margin: var(--px-space-4) var(--px-space-4) var(--px-space-8);
    border-radius: var(--px-radius-full);
    background: var(--px-color-media-fill-strong);
    cursor: pointer;
    touch-action: none;
}

/* 4px 的视觉轨道配 16px 的命中区，细轨道也点得中。 */
.video-player__track::before {
    content: '';
    position: absolute;
    inset: calc(var(--px-space-8) * -1) 0;
}

.video-player__buffered {
    position: absolute;
    top: 0;
    bottom: 0;
    left: 0;
    border-radius: var(--px-radius-full);
    background: var(--px-color-media-fill-soft);
}

.video-player__played {
    position: absolute;
    top: 0;
    bottom: 0;
    left: 0;
    border-radius: var(--px-radius-full);
    background: var(--px-color-brand);
}

.video-player__handle {
    position: absolute;
    top: 50%;
    width: 10px;
    height: 10px;
    border: 2px solid var(--px-color-media-panel-strong);
    border-radius: 50%;
    background: var(--px-color-text-on-accent);
    box-shadow: var(--px-color-media-shadow-1);
    transform: translate(-50%, -50%);
}

.video-player__preview {
    position: absolute;
    bottom: calc(100% + var(--px-space-8));
    padding: var(--px-space-2) var(--px-space-8);
    border-radius: var(--px-radius-8);
    background: var(--px-color-media-panel-strong);
    color: var(--px-color-text-on-accent);
    font-size: var(--px-font-size-12);
    line-height: 18px;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
    pointer-events: none;
    text-align: center;
    transform: translateX(-50%);
}

/* 画面预览卡：160×90，1px 描边 + 1px 内高光；取不到帧时整卡不渲染。 */
.video-player__preview-frame {
    display: block;
    width: 160px;
    height: 90px;
    margin: 0 auto var(--px-space-4);
    border: 1px solid var(--px-color-media-line-strong);
    border-radius: var(--px-radius-8);
    background: var(--px-color-media-fill-strong);
    box-shadow: inset 0 1px 0 var(--px-color-media-line-strong);
    object-fit: cover;
}

/* 雪碧图预览：按行列裁切本地大图，比例由内联 aspect-ratio 决定。 */
.video-player__preview-frame--sprite {
    height: auto;
    background-repeat: no-repeat;
}

.video-player__preview-time {
    display: block;
}

.video-player__row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--px-space-4);
    min-height: var(--px-space-32);
    color: var(--px-color-media-ink-1);
}

.video-player__spacer {
    flex: 1 1 auto;
}

.video-player__button {
    display: inline-flex;
    width: var(--px-space-32);
    height: var(--px-space-32);
    flex: 0 0 auto;
    align-items: center;
    justify-content: center;
    padding: 0;
    border: 1px solid transparent;
    border-radius: 50%;
    background: transparent;
    color: var(--px-color-media-ink-1);
    font-size: var(--px-font-size-12);
    line-height: 18px;
    transition:
        background var(--px-motion-fast) var(--px-ease-standard),
        color var(--px-motion-fast) var(--px-ease-standard);
}

.video-player__button:hover {
    background: var(--px-color-media-fill-hover);
}

/* 循环开启：图标压品牌色，不另加底色。 */
.video-player__button--on,
.video-player__button--on:hover {
    color: var(--px-color-brand);
}

/* 播放键是主操作：品牌色实心圆，与查看器其它主按钮一致。 */
.video-player__button--play,
.video-player__button--play:hover {
    background: var(--px-color-brand);
    color: var(--px-color-text-on-accent);
}

.video-player__button--play:hover {
    background: color-mix(in srgb, var(--px-color-brand) 84%, var(--px-color-media-ink-1));
}

.video-player__button svg {
    display: block;
}

.video-player__row :deep(.ant-btn) {
    color: var(--px-color-text-on-accent);
    background: transparent;
}

.video-player__row svg,
.video-player__row :deep(.anticon) {
    color: inherit;
    fill: currentColor;
}

.video-player__time {
    flex: 0 0 auto;
    padding-inline: var(--px-space-4);
    color: var(--px-color-media-ink-2);
    font-size: var(--px-font-size-12);
    line-height: 18px;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}

.video-player__volume {
    display: inline-flex;
    flex: 0 1 auto;
    align-items: center;
    gap: var(--px-space-2);
}

.video-player__volume-slider {
    width: 72px;
}

.video-player__speed {
    flex: 0 0 auto;
}

.video-player__speed :deep(.ant-select) {
    min-width: 64px;
    /*
     * 组件库把下拉底色放在 CSS 变量里：只改 .ant-select-selector 已经匹配不到，
     * 这里直接覆盖变量，倍速标签才会跟随深色玻璃面板。
     */
    --ant-select-selector-bg: var(--px-color-media-fill);
    --ant-select-background-color: var(--px-color-media-fill);
    --ant-select-border-color: var(--px-color-media-line-strong);
    --ant-select-color: var(--px-color-media-ink-1);
    --ant-select-active-border-color: var(--px-color-brand);
    --ant-color-bg-container: var(--px-color-media-fill);
    color: var(--px-color-media-ink-1);
}

/* 倍速改成胶囊小标签，避免默认下拉框在玻璃面板里显得又高又白。 */
.video-player__speed :deep(.ant-select-selector) {
    height: var(--px-space-24);
    padding: 0 var(--px-space-8);
    border-radius: var(--px-radius-full);
}

.video-player__speed :deep(.ant-select-selection-item) {
    line-height: var(--px-space-24);
}

/* 深色玻璃上的倍速选择与音量滑杆：只改颜色，不改组件结构。 */
.video-player__speed :deep(.ant-select-selector) {
    border-color: var(--px-color-media-line-strong);
    background: var(--px-color-media-fill-strong);
}

.video-player__speed :deep(.ant-select-selection-item),
.video-player__speed :deep(.ant-select-arrow) {
    color: var(--px-color-text-on-accent);
}

.video-player__volume-slider :deep(.ant-slider-rail) {
    background: var(--px-color-media-fill-strong);
}

.video-player__volume-slider :deep(.ant-slider-track) {
    background: var(--px-color-brand);
}

.video-player__volume-slider :deep(.ant-slider-handle::after) {
    box-shadow: 0 0 0 2px var(--px-color-text-on-accent);
}

@media (max-width: 599px) {
    .video-player__controls {
        bottom: var(--px-space-8);
        width: calc(100% - var(--px-space-16));
    }

    .video-player__panel {
        border-radius: var(--px-radius-12);
    }

    /* 窄屏优先保住播放、进度与翻页，音量滑杆让位给静音按钮。 */
    .video-player__volume-slider {
        display: none;
    }

    .video-player__time {
        padding-inline: 0;
    }
}
</style>
