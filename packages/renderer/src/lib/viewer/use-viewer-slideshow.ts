import { onBeforeUnmount, ref, watch, type Ref } from 'vue'

/** 幻灯片每张停留时长。 */
const slideshowIntervalMs = 5000

/** 幻灯片依赖。 */
export interface ViewerSlideshowOptions {
    /** 是否还能翻到下一张 */
    readonly hasNext: Ref<boolean>
    /** 翻页函数 */
    readonly step: (delta: number) => void
}

/** 幻灯片状态与操作。 */
export interface ViewerSlideshowState {
    /** 是否正在播放 */
    readonly playing: Ref<boolean>
    /** 开始或停止 */
    readonly toggle: () => void
    /** 停止并清理计时器 */
    readonly stop: () => void
    /** 手动翻页后重置节奏 */
    readonly restart: () => void
}

/**
 * 查看器幻灯片。
 *
 * 固定 5 秒一张，到末尾自动停；手动翻页会重置计时，避免刚翻完又被推一张。
 *
 * @param options 翻页能力
 * @returns 播放状态与操作
 */
export function useViewerSlideshow(options: ViewerSlideshowOptions): ViewerSlideshowState {
    const playing = ref(false)
    let timer: ReturnType<typeof setInterval> | null = null

    /**
     * 停止播放并清理计时器。
     *
     * @returns 无
     */
    function stop(): void {
        playing.value = false
        if (timer !== null) {
            clearInterval(timer)
            timer = null
        }
    }

    /**
     * 启动计时器；已在播放时先清理旧计时。
     *
     * @returns 无
     */
    function start(): void {
        if (timer !== null) {
            clearInterval(timer)
        }
        timer = setInterval(() => {
            if (!options.hasNext.value) {
                stop()
                return
            }
            options.step(1)
        }, slideshowIntervalMs)
    }

    /**
     * 切换播放状态；没有下一张时不启动。
     *
     * @returns 无
     */
    function toggle(): void {
        if (playing.value) {
            stop()
            return
        }
        if (!options.hasNext.value) {
            return
        }
        playing.value = true
        start()
    }

    /**
     * 手动翻页后重置节奏。
     *
     * @returns 无
     */
    function restart(): void {
        if (playing.value) {
            start()
        }
    }

    watch(options.hasNext, (value) => {
        if (!value) {
            stop()
        }
    })

    onBeforeUnmount(stop)

    return { playing, toggle, stop, restart }
}
