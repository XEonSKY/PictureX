import { ref, type Ref } from 'vue'

/** 实时播放统计。 */
export interface VideoStatsValues {
    /** 累计解码帧数 */
    decodedFrames: number
    /** 累计丢帧数 */
    droppedFrames: number
    /** 当前播放位置之后的缓冲时长（毫秒） */
    bufferedAheadMs: number
    /** 最近一次采样算出的实时帧率 */
    fps: number
}

/** 元数据就绪信息。 */
export interface VideoMetadataInfo {
    /** 画面宽度（像素） */
    width: number
    /** 画面高度（像素） */
    height: number
    /** 视频时长（毫秒） */
    durationMs: number
}

/** 统计与首帧抓取的依赖。 */
export interface VideoStatsOptions {
    /** 视频元素 */
    videoEl: Ref<HTMLVideoElement | null>
    /** 播放器时长（毫秒），元数据就绪后写入 */
    durationMs: Ref<number>
    /** 首帧是否已解码；由调用方统一持有，切换资产时复位 */
    frameReady: Ref<boolean>
    /** 实时统计回调 */
    onStats?: (stats: VideoStatsValues) => void
    /** 元数据就绪回调 */
    onMetadata?: (info: VideoMetadataInfo) => void
}

/** 播放统计、首帧封面与元数据事件。 */
export interface VideoStats {
    /** 实时播放统计 */
    readonly stats: Ref<VideoStatsValues>
    /** 最近一次抓到的封面帧 */
    readonly coverFrame: Ref<string | null>
    /** 采样播放统计 */
    readonly sampleStats: (now: number) => void
    /** 清空统计基线 */
    readonly resetStats: () => void
    /** 把当前画面抓成封面帧 */
    readonly captureFrame: () => string | null
    /** 首帧可读后的处理，返回抓到的封面帧 */
    readonly handleLoadedData: () => string | null
    /** 元数据就绪后的处理：时长、首帧标记与 metadata 事件 */
    readonly handleLoadedMetadata: () => void
}

/** 统计采样的最小间隔（毫秒）。 */
const statsIntervalMs = 900

/**
 * 管理播放统计、首帧封面与元数据事件。
 *
 * 统计每秒不到一次，解码帧率按两次采样的差值计算；跨源视频污染画布时
 * 封面抓取返回 null，由调用方回落占位。
 *
 * @param options 统计依赖
 * @returns 统计状态与处理函数
 */
export function useVideoStats(options: VideoStatsOptions): VideoStats {
    /** 实时播放统计。 */
    const stats = ref<VideoStatsValues>({
        decodedFrames: 0,
        droppedFrames: 0,
        bufferedAheadMs: 0,
        fps: 0,
    })
    /** 最近一次抓到的封面帧。 */
    const coverFrame = ref<string | null>(null)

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
        const element = options.videoEl.value
        if (!element) {
            return
        }
        if (lastStatsAt === 0) {
            lastStatsAt = now
            return
        }
        if (now - lastStatsAt < statsIntervalMs) {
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
        options.onStats?.(stats.value)
    }

    /**
     * 清空统计基线，避免把上一条视频的帧数算进来。
     *
     * @returns 无
     */
    function resetStats(): void {
        lastStatsAt = 0
        lastDecodedFrames = 0
        stats.value = { decodedFrames: 0, droppedFrames: 0, bufferedAheadMs: 0, fps: 0 }
    }

    /**
     * 把当前画面抓成封面帧：用于详情预览与系统媒体控制的缩略图。
     *
     * 跨源视频若污染画布会抛错，此时返回 null，由调用方回落占位。
     *
     * @returns 封面帧 data URL；失败时为 null
     */
    function captureFrame(): string | null {
        const element = options.videoEl.value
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
     * 首帧可读后抓一张封面，并标记首帧已就绪。
     *
     * @returns 封面帧 data URL；失败时为 null
     */
    function handleLoadedData(): string | null {
        options.frameReady.value = true
        const frame = captureFrame()
        coverFrame.value = frame
        return frame
    }

    /**
     * 元数据就绪后同步时长、首帧标记并发出 metadata 事件。
     *
     * @returns 无
     */
    function handleLoadedMetadata(): void {
        const element = options.videoEl.value
        if (!element) {
            return
        }
        // 有了视频尺寸就能按真实比例撑开，不必等首帧解码。
        options.frameReady.value = true
        if (Number.isFinite(element.duration) && element.duration > 0) {
            options.durationMs.value = element.duration * 1000
        }
        options.onMetadata?.({
            width: element.videoWidth,
            height: element.videoHeight,
            durationMs: options.durationMs.value,
        })
    }

    return {
        stats,
        coverFrame,
        sampleStats,
        resetStats,
        captureFrame,
        handleLoadedData,
        handleLoadedMetadata,
    }
}
