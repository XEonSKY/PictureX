import { nextTick } from 'vue'
import type { ComputedRef, Ref } from 'vue'
import { rectForAspect } from '../../../util/crop-geometry'
import type { CropRect } from '../../../util/crop-geometry'
import { backgroundLayerId } from '../../../util/editor-core'
import type { EditorFrame } from '../../../util/editor-core'
import type { EditorFormat } from './use-editor-shared'
import { MAX_GIF_FRAMES, MAX_GIF_PIXELS } from './use-editor-shared'

/** ImageDecoder 输出的一帧。 */
interface DecodedFrameImage {
    /** 帧宽 */
    readonly displayWidth: number
    /** 帧高 */
    readonly displayHeight: number
    /** 帧时长（微秒） */
    readonly duration: number | null
    /** 释放帧资源 */
    close: () => void
}

/** ImageDecoder 轨道。 */
interface DecoderTrack {
    /** 帧数 */
    readonly frameCount: number
}

/** ImageDecoder 实例。 */
interface DecoderInstance {
    /** 轨道状态 */
    readonly tracks: { ready: Promise<void>; selectedTrack: DecoderTrack | null }
    /**
     * 解码指定帧
     *
     * @param options 帧序号与完整帧选项
     * @returns 解码结果
     */
    decode: (options: {
        frameIndex: number
        completeFramesOnly?: boolean
    }) => Promise<{ image: DecodedFrameImage }>
    /** 释放解码器 */
    close: () => void
}

/** ImageDecoder 构造函数。 */
type DecoderCtor = new (init: { data: ArrayBuffer; type: string }) => DecoderInstance

/** 原图载入的依赖。 */
export interface EditorSourceDeps {
    /** 原图地址 */
    src: () => string
    /** 源图像素宽 */
    width: () => number
    /** 源图像素高 */
    height: () => number
    /** 原文件名 */
    filename: () => string
    /** 源图元素 */
    image: Ref<HTMLImageElement | null>
    /** 各帧画面 */
    frameImages: Ref<CanvasImageSource[]>
    /** 帧缩略图 */
    frameThumbs: Ref<string[]>
    /** 源图像素尺寸 */
    natural: Ref<{ width: number; height: number }>
    /** 载入中 */
    loading: Ref<boolean>
    /** 载入失败 */
    loadFailed: Ref<boolean>
    /** 是否存在动图帧 */
    animated: Ref<boolean>
    /** 动图帧数是否被截断 */
    framesLimited: Ref<boolean>
    /** 帧 */
    frames: Ref<EditorFrame[]>
    /** 当前帧序号 */
    frameIndex: Ref<number>
    /** 输出格式 */
    format: Ref<EditorFormat>
    /** 裁剪框 */
    crop: Ref<CropRect>
    /** 显示空间尺寸 */
    displaySize: ComputedRef<{ width: number; height: number }>
    /** 是否已有笔迹改动 */
    hasEdits: () => boolean
    /** 重置编辑模型 */
    resetModel: () => void
    /** 重绘全部图层 */
    repaint: () => void
    /** 安排一次体积估算 */
    scheduleMeasure: () => void
}

/**
 * 创建原图与动图帧的载入逻辑。
 *
 * @param deps 载入依赖
 * @returns 原图载入方法
 */
export function useEditorSource(deps: EditorSourceDeps) {
    /** 动图解码令牌：切换图片时作废旧结果。 */
    let animationToken = 0

    /**
     * 生成帧缩略图。
     *
     * @param source 帧画面
     * @returns 缩略图 data URL
     */
    function makeThumb(source: CanvasImageSource): string {
        const width = 48
        const height = 36
        const canvas = document.createElement('canvas')
        canvas.width = width
        canvas.height = height
        const context = canvas.getContext('2d')
        if (!context) {
            return ''
        }
        context.imageSmoothingEnabled = true
        context.drawImage(source, 0, 0, width, height)
        return canvas.toDataURL('image/png')
    }

    /**
     * 解码 GIF 的全部帧；失败时保持静态单帧。
     *
     * @param token 本次载入的令牌，用于丢弃过期结果
     * @returns 无
     */
    async function loadAnimation(token: number): Promise<void> {
        if (!deps.filename() || !/\.gif$/i.test(deps.filename())) {
            return
        }
        const ctor = (window as unknown as { ImageDecoder?: DecoderCtor }).ImageDecoder
        if (!ctor) {
            return
        }
        let buffer: ArrayBuffer
        try {
            const response = await fetch(deps.src())
            buffer = await response.arrayBuffer()
        } catch {
            return
        }
        let decoder: DecoderInstance | null = null
        try {
            decoder = new ctor({ data: buffer, type: 'image/gif' })
            await decoder.tracks.ready
            const track = decoder.tracks.selectedTrack
            const count = track?.frameCount ?? 0
            if (count <= 1) {
                return
            }
            const limit = Math.min(count, MAX_GIF_FRAMES)
            const images: CanvasImageSource[] = []
            const thumbs: string[] = []
            const delays: number[] = []
            let pixels = 0
            for (let index = 0; index < limit; index += 1) {
                const result = await decoder.decode({
                    frameIndex: index,
                    completeFramesOnly: true,
                })
                const frame = result.image
                const width = Math.max(1, frame.displayWidth)
                const height = Math.max(1, frame.displayHeight)
                pixels += width * height
                if (pixels > MAX_GIF_PIXELS) {
                    deps.framesLimited.value = true
                    frame.close()
                    break
                }
                const canvas = document.createElement('canvas')
                canvas.width = deps.natural.value.width || width
                canvas.height = deps.natural.value.height || height
                const context = canvas.getContext('2d')
                if (context) {
                    context.drawImage(frame as unknown as CanvasImageSource, 0, 0, width, height)
                }
                images.push(canvas)
                thumbs.push(makeThumb(canvas))
                delays.push(
                    frame.duration && frame.duration > 0
                        ? Math.max(10, Math.round(frame.duration / 1000))
                        : 100,
                )
                frame.close()
                if (token !== animationToken) {
                    return
                }
            }
            if (images.length <= 1 || token !== animationToken) {
                return
            }
            // 只有还没动过笔时才替换模型，避免把用户已经画下的内容冲掉。
            if (deps.hasEdits()) {
                return
            }
            deps.frameImages.value = images
            deps.frameThumbs.value = thumbs
            deps.frames.value = images.map((_, index) => ({
                id: 'frame-' + String(index + 1),
                delayMs: delays[index] ?? 100,
                ink: { [backgroundLayerId]: [] },
            }))
            deps.frameIndex.value = 0
            deps.animated.value = true
            deps.format.value = 'gif'
            deps.repaint()
            deps.scheduleMeasure()
        } catch {
            // 解码失败按静态图处理，不阻塞编辑。
        } finally {
            decoder?.close()
        }
    }

    /**
     * 载入原图。
     *
     * @returns 无
     */
    function loadSource(): void {
        if (!deps.src()) {
            deps.loadFailed.value = true
            return
        }
        animationToken += 1
        const token = animationToken
        deps.loading.value = true
        deps.loadFailed.value = false
        deps.natural.value = { width: deps.width(), height: deps.height() }
        deps.resetModel()
        const next = new Image()
        next.decoding = 'async'
        // 媒体协议与 http 图源都按跨源取图：拿不到 CORS 头时画布会被污染，导出必然失败。
        if (/^(https?|pxasset|pxfile):/i.test(deps.src())) {
            next.crossOrigin = 'anonymous'
        }
        next.onload = () => {
            if (token !== animationToken) {
                return
            }
            deps.image.value = next
            deps.frameImages.value = [next]
            deps.natural.value = { width: next.naturalWidth, height: next.naturalHeight }
            deps.loading.value = false
            deps.crop.value = rectForAspect('free', deps.displaySize.value)
            void nextTick(() => {
                deps.repaint()
                deps.scheduleMeasure()
            })
            void loadAnimation(token)
        }
        next.onerror = () => {
            deps.image.value = null
            deps.loading.value = false
            deps.loadFailed.value = true
        }
        next.src = deps.src()
    }

    return { loadSource }
}
