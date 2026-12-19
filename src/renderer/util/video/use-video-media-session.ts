import { clamp } from 'es-toolkit'
import { onBeforeUnmount, onMounted, watch, type Ref } from 'vue'
import { t } from '../i18n'

/** 系统媒体控制的依赖。 */
export interface VideoMediaSessionOptions {
    /** 视频元素 */
    videoEl: Ref<HTMLVideoElement | null>
    /** 系统媒体控制里显示的标题 */
    title: Ref<string | undefined>
    /** 封面帧 data URL，用作系统媒体控制的缩略图 */
    coverFrame: Ref<string | null>
    /** 当前播放位置（毫秒） */
    currentMs: Ref<number>
    /** 播放器时长（毫秒） */
    durationMs: Ref<number>
    /** 播放速度字符串 */
    rate: Ref<string>
    /** 相对当前位置跳转 */
    seekBy: (seconds: number) => void
}

/** 系统媒体控制同步接口。 */
export interface VideoMediaSession {
    /** 同步元数据（标题与封面） */
    readonly syncMetadata: () => void
    /** 注册播放、暂停、前后跳转与定位动作 */
    readonly bind: () => void
    /** 同步播放状态 */
    readonly syncPlaybackState: (state: 'playing' | 'paused' | 'none') => void
    /** 同步进度（最多每秒一次） */
    readonly syncPosition: (now: number) => void
}

/**
 * 管理系统媒体控制（SMTC / 媒体键）的元数据、动作与进度。
 *
 * 平台不支持时全部保持静默；标题变化会自动刷新元数据，卸载时把播放状态复位为 none。
 *
 * @param options 系统媒体控制依赖
 * @returns 同步接口
 */
export function useVideoMediaSession(options: VideoMediaSessionOptions): VideoMediaSession {
    /** 系统媒体控制是否可用（SMTC / 媒体键）。 */
    const mediaSessionAvailable = typeof navigator !== 'undefined' && 'mediaSession' in navigator
    /** 上一次写入系统媒体控制进度的时间戳。 */
    let lastPositionSyncAt = 0

    /**
     * 同步系统媒体控制的元数据（含缩略图封面）。
     *
     * @returns 无
     */
    function syncMetadata(): void {
        if (!mediaSessionAvailable) {
            return
        }
        try {
            navigator.mediaSession.metadata = new MediaMetadata({
                title: options.title.value || t('viewer.info.kindVideo'),
                album: 'PictureX',
                artwork: options.coverFrame.value
                    ? [{ src: options.coverFrame.value, sizes: '640x360', type: 'image/jpeg' }]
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
    function bind(): void {
        if (!mediaSessionAvailable) {
            return
        }
        const action = (
            name: MediaSessionAction,
            handler: MediaSessionActionHandler,
        ): [MediaSessionAction, MediaSessionActionHandler] => [name, handler]
        const actions = [
            action('play', () => {
                void options.videoEl.value?.play().catch(() => undefined)
            }),
            action('pause', () => {
                options.videoEl.value?.pause()
            }),
            action('stop', () => {
                options.videoEl.value?.pause()
            }),
            action('seekbackward', (details) => {
                options.seekBy(-(details.seekOffset ?? 10))
            }),
            action('seekforward', (details) => {
                options.seekBy(details.seekOffset ?? 10)
            }),
            action('seekto', (details) => {
                const element = options.videoEl.value
                if (!element || typeof details.seekTime !== 'number') {
                    return
                }
                const duration = Number.isFinite(element.duration)
                    ? element.duration
                    : details.seekTime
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

    /**
     * 同步系统媒体控制的进度（最多每秒一次，避免高频 IPC）。
     *
     * @param now 当前时间戳
     * @returns 无
     */
    function syncPosition(now: number): void {
        if (!mediaSessionAvailable || now - lastPositionSyncAt < 1000) {
            return
        }
        lastPositionSyncAt = now
        const duration = options.durationMs.value / 1000
        if (!(duration > 0)) {
            return
        }
        const position = clamp(options.currentMs.value / 1000, 0, duration)
        try {
            navigator.mediaSession.setPositionState({
                duration,
                position,
                playbackRate: Number(options.rate.value) > 0 ? Number(options.rate.value) : 1,
            })
        } catch {
            // 位置超出范围等边界情况直接跳过。
        }
    }

    watch(options.title, () => {
        syncMetadata()
    })

    onMounted(() => {
        syncMetadata()
        bind()
    })

    onBeforeUnmount(() => {
        syncPlaybackState('none')
    })

    return { syncMetadata, bind, syncPlaybackState, syncPosition }
}
