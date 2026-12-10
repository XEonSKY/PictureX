import { onBeforeUnmount, ref, type Ref } from 'vue'
import { createRequest, requestData } from '../api/core'
import { frameBucketAt } from './time'

/** 悬停预览取帧的默认防抖时长（毫秒）。 */
const framePreviewDelayMs = 200
/** 悬停预览取帧的默认宽度（像素）。 */
const framePreviewWidth = 320
/** 预览时间桶粒度（毫秒）：同一桶内只请求一次，快速拖动不会连发。 */
const frameBucketMs = 1000

/** 时间轴悬停帧预览的依赖。 */
export interface VideoFramePreviewOptions {
    /** 相册 ID */
    albumId: Ref<string>
    /** 资产序号 */
    seq: Ref<number>
    /** 直出地址；有值时没有资产身份，不发起取帧请求 */
    directUrl: Ref<string | null | undefined>
    /** 播放器时长（毫秒） */
    durationMs: Ref<number>
    /** 取帧防抖时长（毫秒） */
    delayMs?: number
    /** 时间桶粒度（毫秒） */
    bucketMs?: number
    /** 取帧宽度（像素） */
    width?: number
    /** 按时间点取一帧；默认走引擎接口，测试可注入 */
    requestFrame?: (albumId: string, seq: number, timeMs: number, width: number) => Promise<string>
}

/** 时间轴悬停帧预览状态。 */
export interface VideoFramePreview {
    /** 悬停预览的画面地址；为空时只显示时间文字 */
    readonly frameUrl: Ref<string | null>
    /** 当前悬停位置所在的时间桶，用于判断响应是否过期 */
    readonly hoverBucket: Ref<number | null>
    /** 安排悬停预览；离开进度条时传 null */
    readonly schedule: (ratio: number | null) => void
    /** 取消定时器并清空悬停预览 */
    readonly clear: () => void
}

/**
 * 默认取帧实现：按资产与时间点向引擎请求一帧画面。
 *
 * @param albumId 相册 ID
 * @param seq 资产序号
 * @param timeMs 毫秒时间
 * @param width 目标宽度（像素）
 * @returns 画面地址
 */
async function fetchFrame(
    albumId: string,
    seq: number,
    timeMs: number,
    width: number,
): Promise<string> {
    const result = await requestData<{ url: string }>(
        createRequest('GET', `/albums/${albumId}/assets/${String(seq)}/frame`, {
            query: { t: String(timeMs), w: String(width) },
        }),
    )
    return result.url
}

/**
 * 管理时间轴悬停帧预览：防抖、时间桶缓存与请求令牌。
 *
 * 同一时间桶只请求一次，失败也记 null 不再重试；换桶后旧响应直接丢弃。
 * 卸载时清掉定时器并递增令牌，避免迟到的响应写进已销毁的组件。
 *
 * @param options 帧预览依赖
 * @returns 悬停帧状态与调度函数
 */
export function useVideoFramePreview(options: VideoFramePreviewOptions): VideoFramePreview {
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
    const delayMs = options.delayMs ?? framePreviewDelayMs
    const bucketMs = options.bucketMs ?? frameBucketMs
    const width = options.width ?? framePreviewWidth
    const requestFrame = options.requestFrame ?? fetchFrame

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
        if (options.directUrl.value || framePending.has(bucket) || frameCache.has(bucket)) {
            return
        }
        framePending.add(bucket)
        const token = frameToken
        try {
            const url = await requestFrame(options.albumId.value, options.seq.value, timeMs, width)
            frameCache.set(bucket, url)
            if (token === frameToken && hoverBucket.value === bucket) {
                frameUrl.value = url
            }
        } catch {
            // 失败静默降级：同一桶不再重试，悬停时只显示时间文字。
            frameCache.set(bucket, null)
        } finally {
            framePending.delete(bucket)
        }
    }

    /**
     * 安排悬停预览：防抖后按时间桶取帧。
     *
     * @param ratio 悬停位置比例（0~1）；离开进度条时传 null
     * @returns 无
     */
    function schedule(ratio: number | null): void {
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
        const duration = options.durationMs.value > 0 ? options.durationMs.value : 0
        if (options.directUrl.value || duration <= 0) {
            return
        }
        const bucket = frameBucketAt(ratio, duration, bucketMs)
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
            void loadFrame(bucket, bucket * bucketMs)
        }, delayMs)
    }

    /**
     * 取消定时器并清空悬停预览。
     *
     * @returns 无
     */
    function clear(): void {
        schedule(null)
    }

    onBeforeUnmount(() => {
        frameToken += 1
        clear()
    })

    return { frameUrl, hoverBucket, schedule, clear }
}
