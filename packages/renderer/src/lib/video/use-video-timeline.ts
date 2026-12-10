import { computed, onBeforeUnmount, ref, type ComputedRef, type Ref } from 'vue'
import { pointerRatio, toPercent } from './time'

/** 时间轴进度、悬停与拖动定位的依赖。 */
export interface VideoTimelineOptions {
    /** 视频元素 */
    videoEl: Ref<HTMLVideoElement | null>
    /** 进度条元素，用于换算指针位置 */
    trackEl: Ref<HTMLElement | null>
    /** 播放器是否就绪 */
    ready: Ref<boolean>
    /** 当前播放位置（毫秒），每帧更新 */
    currentMs: Ref<number>
    /** 已缓冲位置（毫秒），每帧更新 */
    bufferedMs: Ref<number>
    /** 播放器时长（毫秒），每帧校正 */
    durationMs: Ref<number>
    /** 跳到指定比例位置 */
    seekToRatio: (ratio: number) => void
    /** 悬停位置变化；离开进度条时收到 null */
    onHoverChange: (ratio: number | null) => void
    /** 每帧回调：同步系统媒体进度与播放统计 */
    onTick?: (now: number) => void
}

/** 时间轴进度与悬停状态。 */
export interface VideoTimeline {
    /** 是否正在拖动定位 */
    readonly scrubbing: Ref<boolean>
    /** 悬停位置比例；不在进度条上时为 null */
    readonly hoverRatio: Ref<number | null>
    /** 已播放百分比（0~100） */
    readonly playedPercent: ComputedRef<number>
    /** 已缓冲百分比（0~100） */
    readonly bufferedPercent: ComputedRef<number>
    /** 已播放宽度（CSS 百分比） */
    readonly playedWidth: ComputedRef<string>
    /** 已缓冲宽度（CSS 百分比） */
    readonly bufferedWidth: ComputedRef<string>
    /** 悬停位置宽度（CSS 百分比） */
    readonly hoverWidth: ComputedRef<string>
    /** 启动逐帧进度更新 */
    readonly start: () => void
    /** 停止逐帧进度更新 */
    readonly stop: () => void
    /** 在进度条上按下指针：捕获指针并立即定位 */
    readonly onTrackPointerDown: (event: PointerEvent) => void
    /** 拖动定位或悬浮预览时间 */
    readonly onTrackPointerMove: (event: PointerEvent) => void
    /** 指针离开进度条：收起时间与画面预览 */
    readonly onTrackPointerLeave: () => void
    /** 结束拖动定位 */
    readonly onTrackPointerUp: (event: PointerEvent) => void
}

/**
 * 管理时间轴进度：逐帧读进度、悬停比例与拖动定位。
 *
 * 逐帧读取避免 timeupdate 每次触发 Vue 重渲染；卸载时自动取消 RAF。
 *
 * @param options 时间轴依赖
 * @returns 时间轴状态与指针处理
 */
export function useVideoTimeline(options: VideoTimelineOptions): VideoTimeline {
    const scrubbing = ref(false)
    const hoverRatio = ref<number | null>(null)
    const durationForUi = computed(() =>
        options.durationMs.value > 0 ? options.durationMs.value : 0,
    )
    const playedPercent = computed(() => toPercent(options.currentMs.value, durationForUi.value))
    const bufferedPercent = computed(() => toPercent(options.bufferedMs.value, durationForUi.value))
    const playedWidth = computed(() => String(playedPercent.value) + '%')
    const bufferedWidth = computed(() => String(bufferedPercent.value) + '%')
    const hoverWidth = computed(() => String((hoverRatio.value ?? 0) * 100) + '%')

    let rafId: number | null = null

    /**
     * 每帧读取播放进度，避免 timeupdate 每次触发 Vue 重渲染。
     *
     * @returns 无
     */
    function tick(): void {
        const element = options.videoEl.value
        if (element) {
            const nextMs = element.currentTime * 1000
            if (Math.abs(nextMs - options.currentMs.value) > 16) {
                options.currentMs.value = nextMs
            }
            const buffered = element.buffered
            const end = buffered.length > 0 ? buffered.end(buffered.length - 1) * 1000 : 0
            if (Math.abs(end - options.bufferedMs.value) > 200) {
                options.bufferedMs.value = end
            }
            if (
                Number.isFinite(element.duration) &&
                Math.abs(element.duration * 1000 - options.durationMs.value) > 60
            ) {
                options.durationMs.value = element.duration * 1000
            }
            options.onTick?.(performance.now())
        }
        rafId = requestAnimationFrame(tick)
    }

    /**
     * 启动逐帧进度更新。
     *
     * @returns 无
     */
    function start(): void {
        if (rafId !== null) {
            return
        }
        rafId = requestAnimationFrame(tick)
    }

    /**
     * 停止逐帧进度更新。
     *
     * @returns 无
     */
    function stop(): void {
        if (rafId !== null) {
            cancelAnimationFrame(rafId)
            rafId = null
        }
    }

    /**
     * 按指针在进度条上的位置换算比例。
     *
     * @param event 指针事件
     * @returns 0~1 的比例
     */
    function ratioFromEvent(event: PointerEvent): number {
        const element = options.trackEl.value
        if (!element) {
            return 0
        }
        const rect = element.getBoundingClientRect()
        return pointerRatio(event.clientX, rect.left, rect.width)
    }

    /**
     * 在进度条上按下指针：捕获指针并立即定位。
     *
     * @param event 指针事件
     * @returns 无
     */
    function onTrackPointerDown(event: PointerEvent): void {
        if (!options.ready.value) {
            return
        }
        event.preventDefault()
        scrubbing.value = true
        // 拖动定位时收起悬停预览，避免画面停在按下前的时间点。
        options.onHoverChange(null)
        const element = event.currentTarget
        if (element instanceof HTMLElement) {
            element.setPointerCapture(event.pointerId)
        }
        options.seekToRatio(ratioFromEvent(event))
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
            options.seekToRatio(ratio)
            return
        }
        options.onHoverChange(ratio)
    }

    /**
     * 指针离开进度条：收起时间与画面预览。
     *
     * @returns 无
     */
    function onTrackPointerLeave(): void {
        hoverRatio.value = null
        options.onHoverChange(null)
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

    onBeforeUnmount(stop)

    return {
        scrubbing,
        hoverRatio,
        playedPercent,
        bufferedPercent,
        playedWidth,
        bufferedWidth,
        hoverWidth,
        start,
        stop,
        onTrackPointerDown,
        onTrackPointerMove,
        onTrackPointerLeave,
        onTrackPointerUp,
    }
}
