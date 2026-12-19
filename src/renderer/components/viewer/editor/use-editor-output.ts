import { computed } from 'vue'
import type { ComputedRef, Ref } from 'vue'
import { backgroundLayerId, canvasToBlob, renderEditorOutput } from '../../../util/editor-core'
import type { EditorFrame, EditorLayer, EditorRenderLayer } from '../../../util/editor-core'
import type { CropRect, CropRotation } from '../../../util/crop-geometry'
import type { GifFrameInput } from '../../../util/gif-encoder'
import { formatBytes } from '../../../util/format'
import { t } from '../../../util/i18n'
import { MEASURE_PIXELS, PREVIEW_EDGE } from './use-editor-shared'
import type { EditorExportPayload, EditorFormat } from './use-editor-shared'

/** 导出与体积估算的依赖。 */
export interface EditorOutputDeps {
    /** 是否处于编辑模式 */
    open: () => boolean
    /** 源图元素 */
    image: Ref<HTMLImageElement | null>
    /** 源图像素尺寸 */
    natural: Ref<{ width: number; height: number }>
    /** 裁剪框 */
    crop: Ref<CropRect>
    /** 图层 */
    layers: Ref<EditorLayer[]>
    /** 帧 */
    frames: Ref<EditorFrame[]>
    /** 各帧画面 */
    frameImages: Ref<CanvasImageSource[]>
    /** 旋转角度 */
    rotation: Ref<CropRotation>
    /** 水平翻转 */
    flipH: Ref<boolean>
    /** 垂直翻转 */
    flipV: Ref<boolean>
    /** 输出格式 */
    format: Ref<EditorFormat>
    /** 输出质量 */
    quality: Ref<number>
    /** 是否保留透明 */
    keepAlpha: Ref<boolean>
    /** GIF 最大边长 */
    gifMaxEdge: Ref<number>
    /** 是否正在导出 */
    exporting: Ref<boolean>
    /** 预计体积 */
    estimated: Ref<number | null>
    /** 是否正在估算体积 */
    estimating: Ref<boolean>
    /** GIF 编码进度 */
    gifProgress: Ref<number>
    /** 失败提示 */
    failure: Ref<string | null>
    /** 当前帧画面 */
    currentImage: ComputedRef<CanvasImageSource | null>
    /** 当前帧 */
    currentFrame: ComputedRef<EditorFrame | null>
    /** 导出事件 */
    emitExport: (payload: EditorExportPayload) => void
    /** 预览事件 */
    emitPreviewUrl: (url: string) => void
}

/**
 * 创建导出设置、体积估算与保存逻辑。
 *
 * @param deps 导出依赖
 * @returns 导出方法与生命周期清理
 */
export function useEditorOutput(deps: EditorOutputDeps) {
    /** 体积估算防抖。 */
    let measureTimer: number | null = null

    /** 预计体积文案：估算中显示占位，失败或未就绪时显示破折号。 */
    const estimatedText = computed(() => {
        if (deps.estimating.value) {
            return t('editor.estimating')
        }
        return deps.estimated.value === null ? '-' : formatBytes(deps.estimated.value)
    })

    /**
     * 清掉体积估算计时器。
     *
     * @returns 无
     */
    function clearMeasureTimer(): void {
        if (measureTimer !== null) {
            clearTimeout(measureTimer)
            measureTimer = null
        }
    }

    /**
     * 输出底色：JPEG 与不保留透明时铺白底，GIF 允许保留透明。
     *
     * @returns 底色或 null
     */
    function outputBackground(): string | null {
        return deps.format.value === 'jpeg' || !deps.keepAlpha.value ? 'white' : null
    }

    /**
     * 把一帧转成导出用的图层列表。
     *
     * @param frame 目标帧
     * @returns 自底向上的图层
     */
    function renderLayersFor(frame: EditorFrame): EditorRenderLayer[] {
        return deps.layers.value.map((layer) => ({
            layer,
            strokes: frame.ink[layer.id] ?? [],
            background: layer.id === backgroundLayerId,
        }))
    }

    /**
     * 渲染当前帧的最终输出画布。
     *
     * @param scale 输出比例，1 为原尺寸；体积估算时传缩小比例
     * @returns 输出画布
     * @throws {Error} 源图未就绪时抛出
     */
    function renderOutput(scale = 1): HTMLCanvasElement {
        const source = deps.currentImage.value
        const frame = deps.currentFrame.value
        if (!source || !frame) {
            throw new Error('viewer-editor: source image is not ready')
        }
        return renderEditorOutput({
            image: source,
            size: deps.natural.value,
            rotation: deps.rotation.value,
            flipH: deps.flipH.value,
            flipV: deps.flipV.value,
            crop: deps.crop.value,
            layers: renderLayersFor(frame),
            background: outputBackground(),
            scale,
        })
    }

    /**
     * 当前格式的 MIME 类型。
     *
     * @returns MIME 类型
     */
    function outputType(): string {
        return deps.format.value === 'gif' ? 'image/gif' : 'image/' + deps.format.value
    }

    /**
     * 当前格式的质量系数。
     *
     * @returns 0–1；PNG 与 GIF 为 undefined
     */
    function outputQuality(): number | undefined {
        return deps.format.value === 'png' || deps.format.value === 'gif'
            ? undefined
            : deps.quality.value / 100
    }

    /**
     * 估算输出体积。
     *
     * 8K 原图按原尺寸编码一次要几百毫秒，连续拖动会卡住主线程；这里把估算画布
     * 限制在 160 万像素内，再按像素面积折算回原尺寸，只用于给用户一个量级参考。
     *
     * @returns 无
     */
    async function measure(): Promise<void> {
        if (
            !deps.open() ||
            deps.image.value === null ||
            deps.crop.value.width <= 0 ||
            deps.format.value === 'gif'
        ) {
            deps.estimated.value = null
            return
        }
        deps.estimating.value = true
        try {
            const area = deps.crop.value.width * deps.crop.value.height
            const scale = area > MEASURE_PIXELS ? Math.sqrt(MEASURE_PIXELS / area) : 1
            const blob = await canvasToBlob(renderOutput(scale), outputType(), outputQuality())
            deps.estimated.value = scale === 1 ? blob.size : Math.round(blob.size / (scale * scale))
        } catch {
            deps.estimated.value = null
        } finally {
            deps.estimating.value = false
        }
    }

    /**
     * 变更后延迟 300ms 估算体积。
     *
     * @returns 无
     */
    function scheduleMeasure(): void {
        clearMeasureTimer()
        if (!deps.open() || deps.image.value === null) {
            return
        }
        measureTimer = window.setTimeout(() => {
            measureTimer = null
            void measure()
        }, 300)
    }

    /**
     * 把全部帧拼成 GIF 字节。
     *
     * @returns 导出载荷
     * @throws {Error} 没有可编码的帧时抛出
     */
    async function buildGif(): Promise<{
        blob: Blob
        width: number
        height: number
        format: 'gif'
    }> {
        const edge = Math.max(deps.crop.value.width, deps.crop.value.height)
        const scale = edge > 0 ? Math.min(1, deps.gifMaxEdge.value / edge) : 1
        const width = Math.max(1, Math.round(deps.crop.value.width * scale))
        const height = Math.max(1, Math.round(deps.crop.value.height * scale))
        const inputs: GifFrameInput[] = []
        deps.gifProgress.value = 0
        for (let index = 0; index < deps.frames.value.length; index += 1) {
            const frame = deps.frames.value[index]
            const source = deps.frameImages.value[index] ?? deps.currentImage.value
            if (!frame || !source) {
                continue
            }
            const canvas = renderEditorOutput({
                image: source,
                size: deps.natural.value,
                rotation: deps.rotation.value,
                flipH: deps.flipH.value,
                flipV: deps.flipV.value,
                crop: deps.crop.value,
                layers: renderLayersFor(frame),
                background: outputBackground(),
                scale,
            })
            const context = canvas.getContext('2d', { willReadFrequently: true })
            if (context) {
                inputs.push({
                    data: context.getImageData(0, 0, canvas.width, canvas.height).data,
                    delayMs: frame.delayMs,
                })
            }
            deps.gifProgress.value = index + 1
            // 让出一帧，进度与按钮状态才能刷新。
            await new Promise<void>((resolve) => {
                window.setTimeout(resolve, 0)
            })
        }
        if (inputs.length === 0) {
            throw new Error('viewer-editor: no frames to encode')
        }
        // GIF 编码器只在导出 GIF 时才需要，动态 import 避免进入查看器 chunk。
        const { encodeGif } = await import('../../../util/gif-encoder')
        const bytes = encodeGif(width, height, inputs, { loop: 0 })
        return {
            blob: new Blob([Uint8Array.from(bytes)], { type: 'image/gif' }),
            width,
            height,
            format: 'gif',
        }
    }

    /**
     * 收尾：保存并交给宿主接线。
     *
     * @returns 无
     */
    async function save(): Promise<void> {
        if (!deps.open() || deps.exporting.value || deps.image.value === null) {
            return
        }
        deps.exporting.value = true
        deps.failure.value = null
        try {
            if (deps.format.value === 'gif' && deps.frames.value.length > 1) {
                deps.emitExport(await buildGif())
                return
            }
            const canvas = renderOutput()
            const blob = await canvasToBlob(canvas, outputType(), outputQuality())
            deps.emitExport({
                blob,
                width: canvas.width,
                height: canvas.height,
                format: deps.format.value,
            })
        } catch (caught) {
            deps.failure.value = caught instanceof Error ? caught.message : t('common.error')
        } finally {
            deps.exporting.value = false
            deps.gifProgress.value = 0
        }
    }

    /**
     * 生成查看模式用的预览图：限制长边，交给宿主替换原图显示。
     *
     * @returns 无
     */
    function emitPreview(): void {
        if (!deps.open()) {
            return
        }
        try {
            const edge = Math.max(deps.crop.value.width, deps.crop.value.height)
            const scale = edge > PREVIEW_EDGE ? PREVIEW_EDGE / edge : 1
            deps.emitPreviewUrl(renderOutput(scale).toDataURL('image/webp', 0.9))
        } catch {
            // 预览失败不影响编辑本身。
        }
    }

    /**
     * 重置输出设置。
     *
     * @returns 无
     */
    function resetOutput(): void {
        deps.format.value = 'png'
        deps.quality.value = 100
        deps.keepAlpha.value = true
        deps.gifMaxEdge.value = 768
        deps.failure.value = null
    }

    /**
     * 释放输出资源：清掉体积估算计时器。
     *
     * @returns 无
     */
    function dispose(): void {
        clearMeasureTimer()
    }

    return {
        estimatedText,
        save,
        scheduleMeasure,
        emitPreview,
        resetOutput,
        dispose,
    }
}
