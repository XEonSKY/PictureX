<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { clamp } from 'es-toolkit'
import type { VideoPlayback } from '@picturex/contracts'
import {
    PxButton,
    PxIcon,
    PxIconButton,
    PxProgress,
    PxSelect,
    PxSlider,
    PxTooltip,
} from '@picturex/ui'
import { createRequest, requestData } from '../lib/api/core'
import { getAssetVideoPlayback } from '../lib/engine'
import { t } from '../lib/i18n'
import { matchesBinding } from '../lib/keybindings'
import { usePreferences } from '../lib/preferences'
import { useWindowFullscreen } from '../lib/viewer/fullscreen'

/** 组件属性。 */
const props = defineProps<{
    /** 相册 ID */
    albumId: string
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

/** 播放器状态：加载中、转码中、就绪、失败。 */
type PlayerStatus = 'loading' | 'preparing' | 'ready' | 'error'

/** 控件条自动淡出的空闲时长。 */
const idleHideMs = 2500
/** 逐帧步进的假设帧率：容器里没有可靠帧率信息时按 1/30 秒步进。 */
const frameStepSeconds = 1 / 30
/** 方向键快进步长（秒）。 */
const seekStepSeconds = 5
/** 音量滑块步长。 */
const volumeStep = 0.05
/** 转码轮询间隔。 */
const preparePollMs = 700
/** 悬停预览取帧的防抖时长。 */
const framePreviewDelayMs = 200
/** 悬停预览取帧的宽度（像素）。 */
const framePreviewWidth = 320
/** 按住方向键时每次推进的秒数。 */
const holdStepSeconds = 0.35
/** 按住方向键的连发间隔（毫秒）。 */
const holdIntervalMs = 90
/** 预览时间桶粒度：同一桶内只请求一次，快速拖动不会连发。 */
const frameBucketMs = 1000

const status = ref<PlayerStatus>('loading')
const playback = ref<VideoPlayback | null>(null)
const sourceUrl = ref('')
const progress = ref(0)
const errorText = ref('')
const videoEl = ref<HTMLVideoElement | null>(null)
const trackEl = ref<HTMLElement | null>(null)

const playing = ref(false)
const currentMs = ref(0)
const durationMs = ref(0)
const bufferedMs = ref(0)
/** 渲染层共享偏好：视频是否默认静音由设置页控制，只在打开时读取一次。 */
const { videoMutedByDefault, keybindings } = usePreferences()

const volume = ref(1)
const muted = ref(videoMutedByDefault.value)
const rate = ref('1')
const loop = ref(false)
const buffering = ref(false)
/** 首帧是否已经解码：未解码前 video 只有 300×150 的默认尺寸，先隐藏避免画面缩成小黑块。 */
const frameReady = ref(false)
const scrubbing = ref(false)
const hoverRatio = ref<number | null>(null)

/** 控件条可见性：指针静止 2.5 秒后淡出。 */
const controlsVisible = ref(true)

/** 悬停预览的画面地址；为空时只显示时间文字。 */
const frameUrl = ref<string | null>(null)
/** 当前悬停位置所在的时间桶，用于判断响应是否过期。 */
const hoverBucket = ref<number | null>(null)
/** 已请求过的桶 → 地址；失败也记 null，同一桶不再重复请求。 */
const frameCache = new Map<number, string | null>()
/** 在途请求的桶，避免同一桶并发两次。 */
const framePending = new Set<number>()
/** 取帧请求令牌：换到新的时间桶后，旧响应直接丢弃。 */
let frameToken = 0
/** 悬停防抖定时器。 */
let frameTimer: ReturnType<typeof setTimeout> | null = null

/** 播放请求序号：切换资产或重试后，旧的轮询结果直接丢弃。 */
let requestToken = 0
let idleTimer: ReturnType<typeof setTimeout> | null = null
let rafId: number | null = null
let disposed = false

/** 速度选项。 */
const speedOptions = ['0.5', '1', '1.25', '1.5', '2'].map((value) => ({
    label: value + '×',
    value,
}))

const ready = computed(() => status.value === 'ready' && sourceUrl.value !== '')
const durationForUi = computed(() => (durationMs.value > 0 ? durationMs.value : 0))

/**
 * 把毫秒格式化成 `m:ss` 或 `h:mm:ss`。
 *
 * @param milliseconds 毫秒
 * @returns 时间文本
 */
function formatClock(milliseconds: number): string {
    if (!Number.isFinite(milliseconds) || milliseconds <= 0) {
        return '0:00'
    }
    const total = Math.floor(milliseconds / 1000)
    const seconds = total % 60
    const minutes = Math.floor(total / 60) % 60
    const hours = Math.floor(total / 3600)
    const padded = String(seconds).padStart(2, '0')
    if (hours > 0) {
        return hours + ':' + String(minutes).padStart(2, '0') + ':' + padded
    }
    return String(minutes) + ':' + padded
}

const playedPercent = computed(() => {
    if (durationForUi.value <= 0) {
        return 0
    }
    return Math.min(100, Math.max(0, (currentMs.value / durationForUi.value) * 100))
})

const bufferedPercent = computed(() => {
    if (durationForUi.value <= 0) {
        return 0
    }
    return Math.min(100, Math.max(0, (bufferedMs.value / durationForUi.value) * 100))
})

const playedWidth = computed(() => String(playedPercent.value) + '%')
const bufferedWidth = computed(() => String(bufferedPercent.value) + '%')
const hoverWidth = computed(() => String((hoverRatio.value ?? 0) * 100) + '%')

/**
 * 等待指定时长。
 *
 * @param milliseconds 毫秒
 * @returns 定时到达后完成
 */
function delay(milliseconds: number): Promise<void> {
    return new Promise<void>((resolve) => {
        setTimeout(resolve, milliseconds)
    })
}

/**
 * 尝试自动播放；浏览器策略拒绝时保持暂停，不做静默降级。
 *
 * @returns 无
 */
async function attemptAutoplay(): Promise<void> {
    const element = videoEl.value
    if (!element) {
        return
    }
    try {
        await element.play()
    } catch {
        // 自动播放被拒绝时停在首帧，由用户点击播放。
        playing.value = false
    }
}

/**
 * 读取播放准备结果；转码期间轮询进度，直到就绪或失败。
 *
 * @returns 无
 */
async function prepare(): Promise<void> {
    const token = (requestToken += 1)
    status.value = 'loading'
    errorText.value = ''
    progress.value = 0
    frameReady.value = false
    sourceUrl.value = ''
    // 直出模式：地址由调用方给出（外部文件），不必再问引擎要播放准备结果。
    if (props.directUrl) {
        sourceUrl.value = props.directUrl
        status.value = 'ready'
        await nextTick()
        void attemptAutoplay()
        return
    }
    for (;;) {
        let result: VideoPlayback
        try {
            result = await getAssetVideoPlayback(props.albumId, props.seq)
        } catch (error) {
            if (token !== requestToken || disposed) {
                return
            }
            status.value = 'error'
            errorText.value = error instanceof Error ? error.message : ''
            return
        }
        if (token !== requestToken || disposed) {
            return
        }
        playback.value = result
        progress.value = result.progress
        durationMs.value = result.durationMs
        if (result.prepared && (result.url !== '' || result.mode === 'direct')) {
            sourceUrl.value = result.url !== '' ? result.url : (props.originalUrl ?? '')
            status.value = 'ready'
            await nextTick()
            void attemptAutoplay()
            return
        }
        status.value = 'preparing'
        await delay(preparePollMs)
        if (token !== requestToken || disposed) {
            return
        }
    }
}

/**
 * 重新准备播放（失败后重试）。
 *
 * @returns 无
 */
function retry(): void {
    playback.value = null
    void prepare()
}

/**
 * 播放或暂停。
 *
 * @returns 无
 */
function togglePlay(): void {
    const element = videoEl.value
    if (!element) {
        return
    }
    if (element.paused) {
        void element.play().catch(() => undefined)
    } else {
        element.pause()
    }
}

/**
 * 相对当前位置跳转。
 *
 * @param seconds 秒数，负值后退
 * @returns 无
 */
function seekBy(seconds: number): void {
    const element = videoEl.value
    if (!element || !ready.value) {
        return
    }
    const next = element.currentTime + seconds
    const limit = Number.isFinite(element.duration) ? element.duration : next
    element.currentTime = clamp(next, 0, limit)
    currentMs.value = element.currentTime * 1000
}

/**
 * 跳转到指定比例位置。
 *
 * @param ratio 0~1 的比例
 * @returns 无
 */
function seekToRatio(ratio: number): void {
    const element = videoEl.value
    if (!element || !ready.value) {
        return
    }
    const duration = element.duration
    if (!Number.isFinite(duration) || duration <= 0) {
        return
    }
    const clamped = Math.min(1, Math.max(0, ratio))
    element.currentTime = clamped * duration
    currentMs.value = clamped * duration * 1000
}

/**
 * 逐帧步进。
 *
 * @param direction 方向：-1 上一帧、1 下一帧
 * @returns 无
 */
function stepFrame(direction: number): void {
    const element = videoEl.value
    if (!element || !ready.value) {
        return
    }
    element.pause()
    element.currentTime = Math.max(0, element.currentTime + direction * frameStepSeconds)
    currentMs.value = element.currentTime * 1000
}

/**
 * 调整音量。
 *
 * @param delta 音量增量
 * @returns 无
 */
function adjustVolume(delta: number): void {
    setVolume(Math.min(1, Math.max(0, volume.value + delta)))
}

/**
 * 设置音量并在非零时解除静音。
 *
 * @param value 0~1 的音量
 * @returns 无
 */
function setVolume(value: number): void {
    volume.value = Math.round(value * 100) / 100
    muted.value = volume.value === 0
    const element = videoEl.value
    if (element) {
        element.volume = volume.value
        element.muted = muted.value
    }
}

/**
 * 按百分比设置音量（界面用 0–100）。
 *
 * @param value 0–100 的音量
 * @returns 无
 */
function setVolumePercent(value: number): void {
    setVolume(Math.min(100, Math.max(0, value)) / 100)
}

/** 按住方向键的连发定时器。 */
let holdTimer: ReturnType<typeof setInterval> | null = null
/** 当前按住的方向：1 快进、-1 快退、0 空闲。 */
let holdDirection = 0

/**
 * 停止按住快进/快退。
 *
 * @returns 无
 */
function stopHold(): void {
    if (holdTimer !== null) {
        clearInterval(holdTimer)
        holdTimer = null
    }
    holdDirection = 0
}

/**
 * 开始按住快进/快退：每 90ms 推进一小段，形成连续扫动。
 *
 * @param direction 1 快进、-1 快退
 * @returns 无
 */
function startHold(direction: number): void {
    if (holdDirection === direction) {
        return
    }
    stopHold()
    holdDirection = direction
    holdTimer = setInterval(() => {
        seekBy(direction * holdStepSeconds)
    }, holdIntervalMs)
}

/**
 * 松开方向键时结束按住模式。
 *
 * @param event 键盘事件
 * @returns 无
 */
function onHoldKeyup(event: KeyboardEvent): void {
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        stopHold()
    }
}

/** 系统媒体控制是否可用（SMTC / 媒体键）。 */
const mediaSessionAvailable = typeof navigator !== 'undefined' && 'mediaSession' in navigator

/** 最近一次抓到的封面帧。 */
const coverFrame = ref<string | null>(null)

/** 实时播放统计。 */
const stats = ref({ decodedFrames: 0, droppedFrames: 0, bufferedAheadMs: 0, fps: 0 })
/** 上一次采样时间与解码帧数，用于算实时帧率。 */
let lastStatsAt = 0
let lastDecodedFrames = 0

/**
 * 采样播放统计：每秒不到一次，解码帧率按两次采样的差值计算。
 *
 * @param now 当前时间戳
 * @returns 无
 */
function sampleStats(now: number): void {
    const element = videoEl.value
    if (!element) {
        return
    }
    if (lastStatsAt === 0) {
        lastStatsAt = now
        return
    }
    if (now - lastStatsAt < 900) {
        return
    }
    const elapsed = (now - lastStatsAt) / 1000
    lastStatsAt = now
    const quality = element.getVideoPlaybackQuality()
    const dropped = quality.droppedVideoFrames
    const decoded = Math.max(0, quality.totalVideoFrames - dropped)
    const delta = decoded - lastDecodedFrames
    const fps = elapsed > 0 && delta >= 0 ? Math.round((delta / elapsed) * 10) / 10 : 0
    lastDecodedFrames = decoded
    const buffered = element.buffered
    const ahead =
        buffered.length > 0
            ? Math.max(0, buffered.end(buffered.length - 1) - element.currentTime) * 1000
            : 0
    stats.value = {
        decodedFrames: decoded,
        droppedFrames: dropped,
        bufferedAheadMs: ahead,
        fps,
    }
    emit('stats', stats.value)
}

/**
 * 把当前画面抓成封面帧：用于详情预览与系统媒体控制的缩略图。
 *
 * 跨源视频若污染画布会抛错，此时返回 null，由调用方回落占位。
 *
 * @returns 封面帧 data URL；失败时为 null
 */
function captureFrame(): string | null {
    const element = videoEl.value
    if (!element || element.videoWidth <= 0 || element.videoHeight <= 0) {
        return null
    }
    try {
        const scale = Math.min(1, 640 / Math.max(element.videoWidth, element.videoHeight))
        const canvas = document.createElement('canvas')
        canvas.width = Math.max(1, Math.round(element.videoWidth * scale))
        canvas.height = Math.max(1, Math.round(element.videoHeight * scale))
        const context = canvas.getContext('2d')
        if (!context) {
            return null
        }
        context.drawImage(element, 0, 0, canvas.width, canvas.height)
        return canvas.toDataURL('image/jpeg', 0.86)
    } catch {
        return null
    }
}

/**
 * 首帧可读后抓一张封面，并同步给详情面板与系统媒体控制。
 *
 * @returns 无
 */
function onLoadedData(): void {
    frameReady.value = true
    const frame = captureFrame()
    coverFrame.value = frame
    emit('frame', frame)
    syncMediaMetadata()
}

/**
 * 同步系统媒体控制的元数据（含缩略图封面）。
 *
 * @returns 无
 */
function syncMediaMetadata(): void {
    if (!mediaSessionAvailable) {
        return
    }
    try {
        navigator.mediaSession.metadata = new MediaMetadata({
            title: props.title || t('viewer.info.kindVideo'),
            album: 'PictureX',
            artwork: coverFrame.value
                ? [{ src: coverFrame.value, sizes: '640x360', type: 'image/jpeg' }]
                : [],
        })
    } catch {
        // 平台不支持元数据时保持静默。
    }
}

/**
 * 注册系统媒体控制的动作：播放、暂停、前后跳转与定位。
 *
 * @returns 无
 */
function bindMediaSession(): void {
    if (!mediaSessionAvailable) {
        return
    }
    const action = (
        name: MediaSessionAction,
        handler: MediaSessionActionHandler,
    ): [MediaSessionAction, MediaSessionActionHandler] => [name, handler]
    const actions = [
        action('play', () => {
            void videoEl.value?.play().catch(() => undefined)
        }),
        action('pause', () => {
            videoEl.value?.pause()
        }),
        action('stop', () => {
            videoEl.value?.pause()
        }),
        action('seekbackward', (details) => {
            seekBy(-(details.seekOffset ?? 10))
        }),
        action('seekforward', (details) => {
            seekBy(details.seekOffset ?? 10)
        }),
        action('seekto', (details) => {
            const element = videoEl.value
            if (!element || typeof details.seekTime !== 'number') {
                return
            }
            const duration = Number.isFinite(element.duration) ? element.duration : details.seekTime
            element.currentTime = clamp(details.seekTime, 0, duration)
        }),
    ] as const
    for (const [name, handler] of actions) {
        try {
            navigator.mediaSession.setActionHandler(name, handler)
        } catch {
            // 单个动作不受支持时跳过。
        }
    }
}

/**
 * 同步系统媒体控制的播放状态。
 *
 * @param state 播放状态
 * @returns 无
 */
function syncPlaybackState(state: 'playing' | 'paused' | 'none'): void {
    if (!mediaSessionAvailable) {
        return
    }
    try {
        navigator.mediaSession.playbackState = state
    } catch {
        // 忽略不支持的状态写入。
    }
}

/** 上一次写入系统媒体控制进度的时间戳。 */
let lastPositionSyncAt = 0

/**
 * 同步系统媒体控制的进度（最多每秒一次，避免高频 IPC）。
 *
 * @param now 当前时间戳
 * @returns 无
 */
function syncPositionState(now: number): void {
    if (!mediaSessionAvailable || now - lastPositionSyncAt < 1000) {
        return
    }
    lastPositionSyncAt = now
    const duration = durationMs.value / 1000
    if (!(duration > 0)) {
        return
    }
    const position = clamp(currentMs.value / 1000, 0, duration)
    try {
        navigator.mediaSession.setPositionState({
            duration,
            position,
            playbackRate: Number(rate.value) > 0 ? Number(rate.value) : 1,
        })
    } catch {
        // 位置超出范围等边界情况直接跳过。
    }
}

/**
 * 切换静音。
 *
 * @returns 无
 */
function toggleMute(): void {
    muted.value = !muted.value
    const element = videoEl.value
    if (element) {
        element.muted = muted.value
    }
}

/**
 * 切换循环播放。
 *
 * @returns 无
 */
function toggleLoop(): void {
    loop.value = !loop.value
    const element = videoEl.value
    if (element) {
        element.loop = loop.value
    }
}

/**
 * 应用播放速度。
 *
 * @param value 速度字符串
 * @returns 无
 */
function applyRate(value: string): void {
    rate.value = value
    const element = videoEl.value
    const parsed = Number(value)
    if (element && Number.isFinite(parsed) && parsed > 0) {
        element.playbackRate = parsed
    }
}

/** 窗口全屏：查看器与独立窗口共用同一条路径。 */
const { toggle: toggleFullscreen } = useWindowFullscreen()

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
 * 读取某一时间点的画面帧。
 *
 * 直出模式（外部文件）没有资产身份，不发起请求；任何失败都静默降级为时间文字。
 *
 * @param bucket 时间桶序号
 * @param timeMs 该桶对应的毫秒时间
 * @returns 无
 */
async function loadFrame(bucket: number, timeMs: number): Promise<void> {
    if (props.directUrl || framePending.has(bucket) || frameCache.has(bucket)) {
        return
    }
    framePending.add(bucket)
    const token = frameToken
    try {
        const result = await requestData<{ url: string }>(
            createRequest('GET', `/albums/${props.albumId}/assets/${String(props.seq)}/frame`, {
                query: { t: String(timeMs), w: String(framePreviewWidth) },
            }),
        )
        frameCache.set(bucket, result.url)
        if (token === frameToken && hoverBucket.value === bucket) {
            frameUrl.value = result.url
        }
    } catch {
        // 失败静默降级：同一桶不再重试，悬停时只显示时间文字。
        frameCache.set(bucket, null)
    } finally {
        framePending.delete(bucket)
    }
}

/**
 * 安排悬停预览：防抖 200ms 后按时间桶取帧。
 *
 * @param ratio 悬停位置比例（0~1）；离开进度条时传 null
 * @returns 无
 */
function scheduleFrame(ratio: number | null): void {
    if (frameTimer !== null) {
        clearTimeout(frameTimer)
        frameTimer = null
    }
    if (ratio === null) {
        hoverBucket.value = null
        frameUrl.value = null
        return
    }
    // 直出模式没有资产身份，或时长未知时，只保留时间文字。
    if (props.directUrl || durationForUi.value <= 0) {
        return
    }
    const bucket = Math.floor((ratio * durationForUi.value) / frameBucketMs)
    if (hoverBucket.value !== bucket) {
        hoverBucket.value = bucket
        frameUrl.value = null
        frameToken += 1
    }
    const cached = frameCache.get(bucket)
    if (cached !== undefined) {
        frameUrl.value = cached
        return
    }
    frameTimer = setTimeout(() => {
        frameTimer = null
        void loadFrame(bucket, bucket * frameBucketMs)
    }, framePreviewDelayMs)
}

/**
 * 按指针在进度条上的位置换算比例。
 *
 * @param event 指针事件
 * @returns 0~1 的比例
 */
function ratioFromEvent(event: PointerEvent): number {
    const element = trackEl.value
    if (!element) {
        return 0
    }
    const rect = element.getBoundingClientRect()
    if (rect.width <= 0) {
        return 0
    }
    return Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width))
}

/**
 * 在进度条上按下指针：捕获指针并立即定位。
 *
 * @param event 指针事件
 * @returns 无
 */
function onTrackPointerDown(event: PointerEvent): void {
    if (!ready.value) {
        return
    }
    event.preventDefault()
    scrubbing.value = true
    // 拖动定位时收起悬停预览，避免画面停在按下前的时间点。
    scheduleFrame(null)
    const element = event.currentTarget
    if (element instanceof HTMLElement) {
        element.setPointerCapture(event.pointerId)
    }
    seekToRatio(ratioFromEvent(event))
}

/**
 * 拖动定位或悬浮预览时间。
 *
 * @param event 指针事件
 * @returns 无
 */
function onTrackPointerMove(event: PointerEvent): void {
    const ratio = ratioFromEvent(event)
    hoverRatio.value = ratio
    if (scrubbing.value) {
        seekToRatio(ratio)
        return
    }
    scheduleFrame(ratio)
}

/**
 * 指针离开进度条：收起时间与画面预览。
 *
 * @returns 无
 */
function onTrackPointerLeave(): void {
    hoverRatio.value = null
    scheduleFrame(null)
}

/**
 * 结束拖动定位。
 *
 * @param event 指针事件
 * @returns 无
 */
function onTrackPointerUp(event: PointerEvent): void {
    if (!scrubbing.value) {
        return
    }
    scrubbing.value = false
    const element = event.currentTarget
    if (element instanceof HTMLElement && element.hasPointerCapture(event.pointerId)) {
        element.releasePointerCapture(event.pointerId)
    }
}

/**
 * 每帧读取播放进度，避免 timeupdate 每次触发 Vue 重渲染。
 *
 * @returns 无
 */
function tick(): void {
    const element = videoEl.value
    if (element) {
        const nextMs = element.currentTime * 1000
        if (Math.abs(nextMs - currentMs.value) > 16) {
            currentMs.value = nextMs
        }
        const buffered = element.buffered
        const end = buffered.length > 0 ? buffered.end(buffered.length - 1) * 1000 : 0
        if (Math.abs(end - bufferedMs.value) > 200) {
            bufferedMs.value = end
        }
        if (
            Number.isFinite(element.duration) &&
            Math.abs(element.duration * 1000 - durationMs.value) > 60
        ) {
            durationMs.value = element.duration * 1000
        }
        syncPositionState(performance.now())
        sampleStats(performance.now())
    }
    rafId = requestAnimationFrame(tick)
}

/**
 * 播放开始时同步状态。
 *
 * @returns 无
 */
function onPlay(): void {
    playing.value = true
    syncPlaybackState('playing')
}

/**
 * 暂停时同步状态。
 *
 * @returns 无
 */
function onPause(): void {
    playing.value = false
    syncPlaybackState('paused')
}

/**
 * 换源时清空统计基线，避免把上一条视频的帧数算进来。
 *
 * @returns 无
 */
function resetStats(): void {
    lastStatsAt = 0
    lastDecodedFrames = 0
    stats.value = { decodedFrames: 0, droppedFrames: 0, bufferedAheadMs: 0, fps: 0 }
}

/**
 * 元数据就绪后同步时长、音量、速度与循环状态。
 *
 * @returns 无
 */
function onLoadedMetadata(): void {
    const element = videoEl.value
    if (!element) {
        return
    }
    // 有了视频尺寸就能按真实比例撑开，不必等首帧解码。
    frameReady.value = true
    element.volume = volume.value
    element.muted = muted.value
    element.playbackRate = Number(rate.value)
    element.loop = loop.value
    if (Number.isFinite(element.duration) && element.duration > 0) {
        durationMs.value = element.duration * 1000
    }
    emit('metadata', {
        width: element.videoWidth,
        height: element.videoHeight,
        durationMs: durationMs.value,
    })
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

watch(
    () => [props.albumId, props.seq, props.directUrl] as const,
    () => {
        playing.value = false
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
    syncMediaMetadata()
    bindMediaSession()
    window.addEventListener('keyup', onHoldKeyup)
    window.addEventListener('blur', stopHold)
    void prepare()
    rafId = requestAnimationFrame(tick)
})

watch(
    () => props.title,
    () => {
        syncMediaMetadata()
    },
)

onBeforeUnmount(() => {
    disposed = true
    requestToken += 1
    frameToken += 1
    stopHold()
    window.removeEventListener('keyup', onHoldKeyup)
    window.removeEventListener('blur', stopHold)
    syncPlaybackState('none')
    if (frameTimer !== null) {
        clearTimeout(frameTimer)
        frameTimer = null
    }
    // 轮询定时器不在这里取消：让它在下一拍自然结束后由 disposed 检查退出循环，
    // 否则等待中的 prepare() 会永远挂起。
    if (idleTimer !== null) {
        clearTimeout(idleTimer)
        idleTimer = null
    }
    if (rafId !== null) {
        cancelAnimationFrame(rafId)
        rafId = null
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
                @waiting="buffering = true"
                @playing="buffering = false"
                @canplay="buffering = false"
                @ended="playing = false"
                @error="onMediaError"
            />
        </div>

        <!-- 状态层：加载/转码/失败/缓冲，压住画面但不参与布局。 -->
        <div v-if="status !== 'ready'" class="video-player__state" role="status">
            <template v-if="status === 'error'">
                <p class="video-player__state-title">{{ t('video.failed') }}</p>
                <p v-if="errorText" class="video-player__state-detail px-selectable">
                    {{ errorText }}
                </p>
                <PxButton size="small" @click="retry">{{ t('common.retry') }}</PxButton>
            </template>
            <template v-else>
                <p class="video-player__state-title">
                    {{
                        status === 'preparing'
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
                        <img
                            v-if="frameUrl"
                            class="video-player__preview-frame"
                            :src="frameUrl"
                            alt=""
                            @error="frameUrl = null"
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
}

.video-player__state-detail {
    margin: 0;
    color: var(--px-color-media-ink-2);
    font-size: var(--px-font-size-12);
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
    color: var(--px-color-text-on-accent) !important;
    background: transparent !important;
}

.video-player__row svg,
.video-player__row :deep(.anticon) {
    color: inherit !important;
    fill: currentColor;
}

.video-player__time {
    flex: 0 0 auto;
    padding-inline: var(--px-space-4);
    color: var(--px-color-media-ink-2);
    font-size: var(--px-font-size-12);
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
    height: var(--px-space-24) !important;
    padding: 0 var(--px-space-8) !important;
    border-radius: var(--px-radius-full) !important;
}

.video-player__speed :deep(.ant-select-selection-item) {
    line-height: var(--px-space-24) !important;
}

/* 深色玻璃上的倍速选择与音量滑杆：只改颜色，不改组件结构。 */
.video-player__speed :deep(.ant-select-selector) {
    border-color: var(--px-color-media-line-strong) !important;
    background: var(--px-color-media-fill-strong) !important;
}

.video-player__speed :deep(.ant-select-selection-item),
.video-player__speed :deep(.ant-select-arrow) {
    color: var(--px-color-text-on-accent) !important;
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
