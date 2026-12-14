import { clamp } from 'es-toolkit'
import { onBeforeUnmount, ref, type Ref } from 'vue'

/** 逐帧步进的假设帧率：容器里没有可靠帧率信息时按 1/30 秒步进。 */
const frameStepSeconds = 1 / 30
/** 按住方向键时每次推进的秒数。 */
const holdStepSeconds = 0.35
/** 按住方向键的连发间隔（毫秒）。 */
const holdIntervalMs = 90

/** 播放控制的依赖。 */
export interface VideoPlaybackOptions {
    /** 视频元素 */
    videoEl: Ref<HTMLVideoElement | null>
    /** 播放器是否就绪 */
    ready: Ref<boolean>
    /** 当前播放位置（毫秒），跳转后同步写入 */
    currentMs: Ref<number>
    /** 打开时是否默认静音 */
    defaultMuted: boolean
}

/** 播放状态与控件操作。 */
export interface VideoPlaybackControls {
    /** 是否正在播放 */
    readonly playing: Ref<boolean>
    /** 音量（0~1） */
    readonly volume: Ref<number>
    /** 是否静音 */
    readonly muted: Ref<boolean>
    /** 播放速度字符串 */
    readonly rate: Ref<string>
    /** 是否循环播放 */
    readonly loop: Ref<boolean>
    /** 是否正在缓冲 */
    readonly buffering: Ref<boolean>
    /** 尝试自动播放；浏览器策略拒绝时保持暂停 */
    readonly attemptAutoplay: () => Promise<void>
    /** 播放或暂停 */
    readonly togglePlay: () => void
    /** 相对当前位置跳转 */
    readonly seekBy: (seconds: number) => void
    /** 跳转到指定比例位置 */
    readonly seekToRatio: (ratio: number) => void
    /** 逐帧步进 */
    readonly stepFrame: (direction: number) => void
    /** 调整音量 */
    readonly adjustVolume: (delta: number) => void
    /** 设置音量并在非零时解除静音 */
    readonly setVolume: (value: number) => void
    /** 按百分比设置音量（界面用 0–100） */
    readonly setVolumePercent: (value: number) => void
    /** 切换静音 */
    readonly toggleMute: () => void
    /** 切换循环播放 */
    readonly toggleLoop: () => void
    /** 应用播放速度 */
    readonly applyRate: (value: string) => void
    /** 把音量、静音、速度与循环状态写回视频元素 */
    readonly applyElementState: () => void
    /** 停止按住快进/快退 */
    readonly stopHold: () => void
    /** 开始按住快进/快退 */
    readonly startHold: (direction: number) => void
    /** 松开方向键时结束按住模式 */
    readonly onHoldKeyup: (event: KeyboardEvent) => void
}

/**
 * 播放状态与控件操作。
 *
 * 所有状态以 Ref 暴露，视频元素由调用方注入；卸载时自动停止按住连发定时器。
 *
 * @param options 播放控制依赖
 * @returns 播放状态与操作
 */
export function useVideoPlayback(options: VideoPlaybackOptions): VideoPlaybackControls {
    const playing = ref(false)
    const volume = ref(1)
    const muted = ref(options.defaultMuted)
    const rate = ref('1')
    const loop = ref(false)
    const buffering = ref(false)

    /** 按住方向键的连发定时器。 */
    let holdTimer: ReturnType<typeof setInterval> | null = null
    /** 当前按住的方向：1 快进、-1 快退、0 空闲。 */
    let holdDirection = 0

    /**
     * 尝试自动播放；浏览器策略拒绝时保持暂停，不做静默降级。
     *
     * @returns 无
     */
    async function attemptAutoplay(): Promise<void> {
        const element = options.videoEl.value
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
     * 播放或暂停。
     *
     * @returns 无
     */
    function togglePlay(): void {
        const element = options.videoEl.value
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
        const element = options.videoEl.value
        if (!element || !options.ready.value) {
            return
        }
        const next = element.currentTime + seconds
        const limit = Number.isFinite(element.duration) ? element.duration : next
        element.currentTime = clamp(next, 0, limit)
        options.currentMs.value = element.currentTime * 1000
    }

    /**
     * 跳转到指定比例位置。
     *
     * @param ratio 0~1 的比例
     * @returns 无
     */
    function seekToRatio(ratio: number): void {
        const element = options.videoEl.value
        if (!element || !options.ready.value) {
            return
        }
        const duration = element.duration
        if (!Number.isFinite(duration) || duration <= 0) {
            return
        }
        const clamped = Math.min(1, Math.max(0, ratio))
        element.currentTime = clamped * duration
        options.currentMs.value = clamped * duration * 1000
    }

    /**
     * 逐帧步进。
     *
     * @param direction 方向：-1 上一帧、1 下一帧
     * @returns 无
     */
    function stepFrame(direction: number): void {
        const element = options.videoEl.value
        if (!element || !options.ready.value) {
            return
        }
        element.pause()
        element.currentTime = Math.max(0, element.currentTime + direction * frameStepSeconds)
        options.currentMs.value = element.currentTime * 1000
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
        const element = options.videoEl.value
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

    /**
     * 切换静音。
     *
     * @returns 无
     */
    function toggleMute(): void {
        muted.value = !muted.value
        const element = options.videoEl.value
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
        const element = options.videoEl.value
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
        const element = options.videoEl.value
        const parsed = Number(value)
        if (element && Number.isFinite(parsed) && parsed > 0) {
            element.playbackRate = parsed
        }
    }

    /**
     * 把音量、静音、速度与循环状态写回视频元素。
     *
     * @returns 无
     */
    function applyElementState(): void {
        const element = options.videoEl.value
        if (!element) {
            return
        }
        element.volume = volume.value
        element.muted = muted.value
        element.playbackRate = Number(rate.value)
        element.loop = loop.value
    }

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

    onBeforeUnmount(stopHold)

    return {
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
        setVolume,
        setVolumePercent,
        toggleMute,
        toggleLoop,
        applyRate,
        applyElementState,
        stopHold,
        startHold,
        onHoldKeyup,
    }
}
