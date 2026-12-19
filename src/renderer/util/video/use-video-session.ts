import { computed, nextTick, onBeforeUnmount, ref, type ComputedRef, type Ref } from 'vue'
import type { VideoPlayback } from '../../contracts'
import { cancelAssetVideoTranscode, getAssetVideoPlayback } from '../engine'

/** 播放器状态：加载中、转码中、就绪、失败、已取消转码。 */
export type PlayerStatus = 'loading' | 'preparing' | 'ready' | 'error' | 'cancelled'

/** 转码轮询间隔（毫秒）。 */
const preparePollMs = 700

/** 播放准备与来源生命周期的依赖。 */
export interface VideoSessionOptions {
    /** 相册 ID */
    albumId: Ref<string>
    /** 资产序号 */
    seq: Ref<number>
    /** 直出地址；有值时跳过引擎的播放准备与转码轮询 */
    directUrl: Ref<string | null | undefined>
    /** 原文件地址，引擎未给出播放地址时作为后备来源 */
    originalUrl: Ref<string | null | undefined>
    /** 播放器时长（毫秒），播放准备结果会写入这里 */
    durationMs: Ref<number>
    /** 首帧是否已解码；每次准备开始时复位，避免沿用上一条视频的可见状态 */
    frameReady: Ref<boolean>
    /** 来源就绪后的回调：此时 video 标签尚未挂载，需要等一次渲染 */
    onReady?: () => void
    /** 读取播放准备结果；默认走引擎，测试可注入 */
    fetchPlayback?: (albumId: string, seq: number) => Promise<VideoPlayback>
    /** 取消转码；默认走引擎，测试可注入 */
    cancelPlayback?: (albumId: string, seq: number) => Promise<unknown>
}

/** 播放准备、来源地址与错误状态。 */
export interface VideoSession {
    /** 播放器状态 */
    readonly status: Ref<PlayerStatus>
    /** 最近一次播放准备结果 */
    readonly playback: Ref<VideoPlayback | null>
    /** 当前播放地址 */
    readonly sourceUrl: Ref<string>
    /** 转码进度（0~1） */
    readonly progress: Ref<number>
    /** 失败原因 */
    readonly errorText: Ref<string>
    /** 是否可以播放 */
    readonly ready: ComputedRef<boolean>
    /** 读取准备结果；转码期间轮询直到就绪或失败 */
    readonly prepare: () => Promise<void>
    /** 失败后重试 */
    readonly retry: () => void
    /** 取消当前转码并停止轮询 */
    readonly cancel: () => Promise<void>
    /** 释放请求令牌，让在途轮询在下一拍退出 */
    readonly dispose: () => void
}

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
 * 管理播放准备、转码轮询与来源地址生命周期。
 *
 * 切换资产或重试时递增请求令牌，旧的轮询结果会在下一次检查处丢弃；
 * 卸载时只释放令牌而不取消定时器，让等待中的 prepare() 在下一拍自然退出。
 *
 * @param options 会话依赖
 * @returns 播放状态与操作
 */
export function useVideoSession(options: VideoSessionOptions): VideoSession {
    const status = ref<PlayerStatus>('loading')
    const playback = ref<VideoPlayback | null>(null)
    const sourceUrl = ref('')
    const progress = ref(0)
    const errorText = ref('')
    const ready = computed(() => status.value === 'ready' && sourceUrl.value !== '')
    const fetchPlayback = options.fetchPlayback ?? getAssetVideoPlayback
    const cancelPlayback = options.cancelPlayback ?? cancelAssetVideoTranscode

    /** 播放请求序号：切换资产或重试后，旧的轮询结果直接丢弃。 */
    let requestToken = 0
    let disposed = false
    /** 当前正在准备（含转码轮询）的资产身份；就绪或失败后清空。 */
    let activeRequest: { albumId: string; seq: number } | null = null

    /**
     * 尽力取消引擎侧转码任务；取消失败不向上抛出，避免阻塞切换或卸载。
     *
     * @param target 要取消的资产身份
     * @returns 无
     */
    async function cancelRemote(target: { albumId: string; seq: number }): Promise<void> {
        try {
            await cancelPlayback(target.albumId, target.seq)
        } catch {
            // 取消失败只意味着后台任务会继续跑完；界面已停止轮询，不影响其它操作。
        }
    }

    /**
     * 读取播放准备结果；转码期间轮询进度，直到就绪或失败。
     *
     * @returns 无
     */
    async function prepare(): Promise<void> {
        const token = (requestToken += 1)
        const previous = activeRequest
        const nextAlbumId = options.albumId.value
        const nextSeq = options.seq.value
        // 切换资产或重试前，若上一条视频仍在准备/转码，先取消它的引擎侧任务。
        if (
            previous &&
            (status.value === 'preparing' || status.value === 'loading') &&
            (previous.albumId !== nextAlbumId || previous.seq !== nextSeq)
        ) {
            void cancelRemote(previous)
        }
        status.value = 'loading'
        errorText.value = ''
        progress.value = 0
        options.frameReady.value = false
        sourceUrl.value = ''
        activeRequest = null
        // 直出模式：地址由调用方给出（外部文件），不必再问引擎要播放准备结果。
        if (options.directUrl.value) {
            sourceUrl.value = options.directUrl.value
            status.value = 'ready'
            await nextTick()
            void options.onReady?.()
            return
        }
        activeRequest = { albumId: nextAlbumId, seq: nextSeq }
        for (;;) {
            let result: VideoPlayback
            try {
                result = await fetchPlayback(options.albumId.value, options.seq.value)
            } catch (error) {
                if (token !== requestToken || disposed) {
                    return
                }
                status.value = 'error'
                errorText.value = error instanceof Error ? error.message : ''
                activeRequest = null
                return
            }
            if (token !== requestToken || disposed) {
                return
            }
            playback.value = result
            progress.value = result.progress
            options.durationMs.value = result.durationMs
            if (result.prepared && (result.url !== '' || result.mode === 'direct')) {
                sourceUrl.value = result.url !== '' ? result.url : (options.originalUrl.value ?? '')
                status.value = 'ready'
                activeRequest = null
                await nextTick()
                void options.onReady?.()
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
     * 取消当前转码：停止轮询并请求引擎终止任务。
     *
     * @returns 取消请求完成后 resolve
     */
    async function cancel(): Promise<void> {
        const target = activeRequest
        activeRequest = null
        requestToken += 1
        if (!target) {
            return
        }
        await cancelRemote(target)
        if (disposed || status.value === 'ready' || status.value === 'error') {
            return
        }
        status.value = 'cancelled'
        progress.value = 0
    }

    /**
     * 释放请求令牌，让在途轮询在下一拍退出。
     *
     * @returns 无
     */
    function dispose(): void {
        disposed = true
        requestToken += 1
        const target = activeRequest
        activeRequest = null
        if (target) {
            void cancelRemote(target)
        }
    }

    onBeforeUnmount(dispose)

    return {
        status,
        playback,
        sourceUrl,
        progress,
        errorText,
        ready,
        prepare,
        retry,
        cancel,
        dispose,
    }
}
