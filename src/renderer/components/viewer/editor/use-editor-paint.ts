import type { ComputedRef, Ref } from 'vue'
import {
    backgroundLayerId,
    clampOpacity,
    createStroke,
    drawStrokes,
    paintStrokeLayer,
} from '../../../util/editor-core'
import type {
    AffineMatrix,
    EditorFrame,
    EditorLayer,
    EditorStroke,
    EraserMode,
    MosaicSource,
} from '../../../util/editor-core'
import type { CropRect, CropRotation } from '../../../util/crop-geometry'
import { normalizeHex } from '../../../util/color-utils'
import { t } from '../../../util/i18n'
import type { EditorHistoryEntry, EditorToolId } from './use-editor-shared'

/** 绘制与指针交互的依赖。 */
export interface EditorPaintDeps {
    /** 是否处于编辑模式 */
    open: () => boolean
    /** 是否临时切回查看模式 */
    suspended: () => boolean
    /** 源图像素尺寸 */
    natural: Ref<{ width: number; height: number }>
    /** 源图元素 */
    image: Ref<HTMLImageElement | null>
    /** 旋转角度 */
    rotation: Ref<CropRotation>
    /** 水平翻转 */
    flipH: Ref<boolean>
    /** 垂直翻转 */
    flipV: Ref<boolean>
    /** 裁剪框 */
    crop: Ref<CropRect>
    /** 当前工具 */
    tool: Ref<EditorToolId>
    /** 画笔颜色 */
    brushColor: Ref<string>
    /** 画笔粗细 */
    brushSize: Ref<number>
    /** 马赛克颗粒大小 */
    mosaicSize: Ref<number>
    /** 橡皮擦除方式 */
    eraserMode: Ref<EraserMode>
    /** 最近使用颜色 */
    recentColors: Ref<string[]>
    /** 图中取色模式 */
    pickMode: Ref<boolean>
    /** 取色浮层是否展开 */
    colorOpen: Ref<boolean>
    /** 失败提示 */
    failure: Ref<string | null>
    /** 图层 */
    layers: Ref<EditorLayer[]>
    /** 重做栈 */
    redoHistory: Ref<EditorHistoryEntry[]>
    /** 底图与笔迹画布 */
    baseCanvas: Ref<HTMLCanvasElement | null>
    strokeCanvas: Ref<HTMLCanvasElement | null>
    /** 各图层离屏画布 */
    layerCanvases: Map<string, HTMLCanvasElement>
    /** 显示空间尺寸 */
    displaySize: ComputedRef<{ width: number; height: number }>
    /** 舞台落位 */
    view: ComputedRef<{ scale: number; width: number; height: number; left: number; top: number }>
    /** 源坐标 → 预览画布像素坐标的矩阵 */
    displayMatrix: () => AffineMatrix
    /** 显示画布的像素尺寸 */
    canvasPixels: () => { width: number; height: number }
    /** 指针 → 显示坐标 */
    toDisplay: (event: PointerEvent) => { x: number; y: number }
    /** 显示坐标 → 源坐标 */
    toSource: (point: { x: number; y: number }) => { x: number; y: number }
    /** 取某一帧某一图层的笔迹 */
    layerInk: (layerId: string, frame?: EditorFrame | null) => EditorStroke[]
    /** 当前帧 */
    currentFrame: ComputedRef<EditorFrame | null>
    /** 当前帧画面 */
    currentImage: ComputedRef<CanvasImageSource | null>
    /** 当前图层 */
    activeLayer: ComputedRef<EditorLayer | null>
    /** 记录一笔到撤销栈 */
    commitStroke: (stroke: EditorStroke, layerId: string) => void
    /** 安排一次体积估算 */
    scheduleMeasure: () => void
}

/**
 * 创建画布绘制、指针笔迹与取色逻辑。
 *
 * @param deps 绘制依赖
 * @returns 绘制方法与生命周期清理
 */
export function useEditorPaint(deps: EditorPaintDeps) {
    /** 正在绘制的笔迹。 */
    let activeStroke: EditorStroke | null = null
    /** 正在绘制的图层。 */
    let activeStrokeLayer = backgroundLayerId
    /** 重绘请求句柄。 */
    let paintHandle: number | null = null
    /** 当前笔迹开始前所在图层的快照：每帧只在快照上叠加正在绘制的一笔，避免重画整层历史笔迹。 */
    let activeStrokeSnapshot: HTMLCanvasElement | null = null

    /**
     * 按显示尺寸设置画布像素尺寸。
     *
     * @param canvas 目标画布
     * @param width 像素宽
     * @param height 像素高
     * @returns 无
     */
    function sizeCanvas(canvas: HTMLCanvasElement, width: number, height: number): void {
        if (canvas.width !== width) {
            canvas.width = width
        }
        if (canvas.height !== height) {
            canvas.height = height
        }
    }

    /**
     * 马赛克取样来源：始终用未编辑的当前帧画面。
     *
     * @returns 取样来源或 null
     */
    function mosaicSource(): MosaicSource | null {
        const source = deps.currentImage.value
        if (!source) {
            return null
        }
        return { image: source, size: deps.natural.value }
    }

    /**
     * 重绘底图：画面 + 背景层笔迹（透明橡皮把画面擦成真正的透明）。
     *
     * @returns 无
     */
    function paintBase(): void {
        const canvas = deps.baseCanvas.value
        const source = deps.currentImage.value
        if (!canvas || !source || deps.view.value.width <= 0) {
            return
        }
        const pixels = deps.canvasPixels()
        sizeCanvas(canvas, pixels.width, pixels.height)
        const context = canvas.getContext('2d')
        if (!context) {
            return
        }
        context.setTransform(1, 0, 0, 1, 0, 0)
        context.clearRect(0, 0, canvas.width, canvas.height)
        context.imageSmoothingEnabled = true
        context.imageSmoothingQuality = 'high'
        const snapshot = activeStrokeSnapshot
        if (
            activeStroke &&
            activeStrokeLayer === backgroundLayerId &&
            snapshot &&
            snapshot.width === canvas.width &&
            snapshot.height === canvas.height
        ) {
            context.drawImage(snapshot, 0, 0)
            drawStrokes(context, [activeStroke], deps.displayMatrix(), mosaicSource())
            return
        }
        const bottom = deps.layers.value.find((layer) => layer.id === backgroundLayerId)
        if (!bottom || bottom.visible) {
            const matrix = deps.displayMatrix()
            context.setTransform(matrix.a, matrix.b, matrix.c, matrix.d, matrix.e, matrix.f)
            context.drawImage(source, 0, 0, deps.natural.value.width, deps.natural.value.height)
            context.setTransform(1, 0, 0, 1, 0, 0)
            if (bottom) {
                drawStrokes(
                    context,
                    deps.layerInk(backgroundLayerId),
                    deps.displayMatrix(),
                    mosaicSource(),
                )
            }
        }
    }

    /**
     * 重绘一个笔迹图层。
     *
     * @param layerId 图层标识
     * @returns 无
     */
    function paintLayer(layerId: string): void {
        if (layerId === backgroundLayerId) {
            return
        }
        const layer = deps.layers.value.find((item) => item.id === layerId)
        if (!layer) {
            return
        }
        const pixels = deps.canvasPixels()
        let canvas = deps.layerCanvases.get(layerId)
        if (!canvas) {
            canvas = document.createElement('canvas')
            deps.layerCanvases.set(layerId, canvas)
        }
        sizeCanvas(canvas, pixels.width, pixels.height)
        const context = canvas.getContext('2d')
        if (!context) {
            return
        }
        context.setTransform(1, 0, 0, 1, 0, 0)
        context.clearRect(0, 0, canvas.width, canvas.height)
        const snapshot = activeStrokeSnapshot
        if (
            activeStroke &&
            activeStrokeLayer === layerId &&
            snapshot &&
            snapshot.width === canvas.width &&
            snapshot.height === canvas.height
        ) {
            context.drawImage(snapshot, 0, 0)
            paintStrokeLayer(
                context,
                [activeStroke],
                deps.natural.value,
                deps.rotation.value,
                deps.flipH.value,
                deps.flipV.value,
                deps.view.value.scale,
                mosaicSource(),
            )
            return
        }
        paintStrokeLayer(
            context,
            deps.layerInk(layerId),
            deps.natural.value,
            deps.rotation.value,
            deps.flipH.value,
            deps.flipV.value,
            deps.view.value.scale,
            mosaicSource(),
        )
    }

    /**
     * 把可见的笔迹图层合成到预览层。
     *
     * @returns 无
     */
    function compositeInk(): void {
        const canvas = deps.strokeCanvas.value
        if (!canvas || deps.view.value.width <= 0) {
            return
        }
        const pixels = deps.canvasPixels()
        sizeCanvas(canvas, pixels.width, pixels.height)
        const context = canvas.getContext('2d')
        if (!context) {
            return
        }
        context.setTransform(1, 0, 0, 1, 0, 0)
        context.clearRect(0, 0, canvas.width, canvas.height)
        for (const layer of deps.layers.value) {
            if (layer.id === backgroundLayerId || !layer.visible) {
                continue
            }
            const source = deps.layerCanvases.get(layer.id)
            if (!source || source.width !== canvas.width || source.height !== canvas.height) {
                continue
            }
            context.globalAlpha = clampOpacity(layer.opacity)
            context.drawImage(source, 0, 0)
        }
        context.globalAlpha = 1
    }

    /**
     * 重绘全部图层。
     *
     * @returns 无
     */
    function repaint(): void {
        paintBase()
        for (const layer of deps.layers.value) {
            if (layer.id !== backgroundLayerId) {
                paintLayer(layer.id)
            }
        }
        compositeInk()
    }

    /**
     * 下一帧重绘当前笔迹所在的层，避免指针移动把主线程压满。
     *
     * @returns 无
     */
    function requestStrokePaint(): void {
        if (paintHandle !== null) {
            return
        }
        paintHandle = window.requestAnimationFrame(() => {
            paintHandle = null
            if (activeStrokeLayer === backgroundLayerId) {
                paintBase()
            } else {
                paintLayer(activeStrokeLayer)
            }
            compositeInk()
        })
    }

    /**
     * 把颜色推进最近使用列表。
     *
     * @param value 颜色值
     * @returns 无
     */
    function rememberColor(value: string): void {
        const next = [value, ...deps.recentColors.value.filter((item) => item !== value)]
        deps.recentColors.value = next.slice(0, 8)
    }

    /**
     * 提交一个新的画笔颜色。
     *
     * @param value 颜色值
     * @returns 无
     */
    function onColorChange(value: string): void {
        const normalized = normalizeHex(value) ?? value
        deps.brushColor.value = normalized
        rememberColor(normalized)
    }

    /**
     * 处理取色器请求：屏幕取色走 EyeDropper，图中取色切换到采样模式。
     *
     * @param mode 取色方式
     * @returns 无
     */
    async function onPickColor(mode: 'screen' | 'image'): Promise<void> {
        if (mode === 'image') {
            deps.colorOpen.value = false
            deps.pickMode.value = true
            return
        }
        const ctor = (
            window as unknown as {
                EyeDropper?: new () => { open: () => Promise<{ sRGBHex: string }> }
            }
        ).EyeDropper
        if (!ctor) {
            deps.failure.value = t('editor.eyedropperUnsupported')
            return
        }
        try {
            const result = await new ctor().open()
            onColorChange(result.sRGBHex)
        } catch {
            // 用户取消取色不是错误，保持原颜色。
        }
    }

    /**
     * 在画布上按显示坐标采样颜色。
     *
     * @param event 指针事件
     * @returns 无
     */
    function sampleColorAt(event: PointerEvent): void {
        const canvas = deps.baseCanvas.value
        if (!canvas) {
            return
        }
        const rect = canvas.getBoundingClientRect()
        if (rect.width <= 0 || rect.height <= 0) {
            return
        }
        const x = Math.min(
            canvas.width - 1,
            Math.max(0, Math.round(((event.clientX - rect.left) / rect.width) * canvas.width)),
        )
        const y = Math.min(
            canvas.height - 1,
            Math.max(0, Math.round(((event.clientY - rect.top) / rect.height) * canvas.height)),
        )
        // 主画布按默认参数创建，再次带 willReadFrequently 获取不会生效；
        // 用独立 1×1 采样画布（创建时即指定 willReadFrequently）读取单个像素。
        const sampler = document.createElement('canvas')
        sampler.width = 1
        sampler.height = 1
        const context = sampler.getContext('2d', { willReadFrequently: true })
        if (!context) {
            return
        }
        context.drawImage(canvas, x, y, 1, 1, 0, 0, 1, 1)
        const data = context.getImageData(0, 0, 1, 1).data
        const hex =
            '#' +
            [data[0] ?? 0, data[1] ?? 0, data[2] ?? 0]
                .map((value) => value.toString(16).padStart(2, '0'))
                .join('')
        onColorChange(hex)
        deps.pickMode.value = false
    }

    /**
     * 开始一笔：按下即落点，并清空重做栈。
     *
     * @param event 指针事件
     * @returns 无
     */
    function onCanvasPointerDown(event: PointerEvent): void {
        if (
            !deps.open() ||
            deps.suspended() ||
            deps.tool.value === 'crop' ||
            deps.image.value === null
        ) {
            return
        }
        if (deps.pickMode.value) {
            event.preventDefault()
            sampleColorAt(event)
            return
        }
        const layer = deps.activeLayer.value
        if (!layer || !layer.visible) {
            return
        }
        event.preventDefault()
        try {
            deps.strokeCanvas.value?.setPointerCapture(event.pointerId)
        } catch {
            // 合成事件没有真实指针，捕获失败不影响本次绘制。
        }
        const stroke = createStroke({
            tool: deps.tool.value,
            color: deps.brushColor.value,
            width: Math.max(1, deps.brushSize.value / Math.max(deps.view.value.scale, 0.0001)),
            point: deps.toSource(deps.toDisplay(event)),
            eraserMode: deps.eraserMode.value,
            mosaicSize: deps.mosaicSize.value,
        })
        activeStroke = stroke
        activeStrokeLayer = layer.id
        activeStrokeSnapshot = null
        const sourceCanvas =
            layer.id === backgroundLayerId
                ? deps.baseCanvas.value
                : deps.layerCanvases.get(layer.id)
        if (sourceCanvas && sourceCanvas.width > 0 && sourceCanvas.height > 0) {
            const snapshot = document.createElement('canvas')
            snapshot.width = sourceCanvas.width
            snapshot.height = sourceCanvas.height
            snapshot.getContext('2d')?.drawImage(sourceCanvas, 0, 0)
            activeStrokeSnapshot = snapshot
        }
        deps.layerInk(layer.id).push(stroke)
        deps.redoHistory.value = []
        requestStrokePaint()
    }

    /**
     * 指针移动：追加折线点。
     *
     * @param event 指针事件
     * @returns 无
     */
    function onCanvasPointerMove(event: PointerEvent): void {
        if (!activeStroke) {
            return
        }
        event.preventDefault()
        activeStroke.points.push(deps.toSource(deps.toDisplay(event)))
        requestStrokePaint()
    }

    /**
     * 结束当前笔迹并触发体积估算。
     *
     * @returns 无
     */
    function endStroke(): void {
        if (!activeStroke) {
            return
        }
        const stroke = activeStroke
        deps.commitStroke(stroke, activeStrokeLayer)
        activeStroke = null
        activeStrokeSnapshot = null
        requestStrokePaint()
        deps.scheduleMeasure()
    }

    /**
     * 丢弃正在绘制的笔迹（不写入撤销栈）。
     *
     * @returns 无
     */
    function cancelStroke(): void {
        activeStroke = null
        activeStrokeSnapshot = null
    }

    /**
     * 释放绘制资源：取消待执行的重绘并丢弃当前笔迹。
     *
     * @returns 无
     */
    function dispose(): void {
        if (paintHandle !== null) {
            window.cancelAnimationFrame(paintHandle)
            paintHandle = null
        }
        activeStroke = null
        activeStrokeSnapshot = null
    }

    return {
        repaint,
        requestStrokePaint,
        onColorChange,
        onPickColor,
        onCanvasPointerDown,
        onCanvasPointerMove,
        endStroke,
        cancelStroke,
        dispose,
    }
}
