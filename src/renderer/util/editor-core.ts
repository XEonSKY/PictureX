/**
 * 查看器内联编辑器的纯几何、图层与绘制工具。
 *
 * 坐标系与裁剪几何保持一致：源坐标以原图像素为单位，显示坐标是「先翻转、再顺时针旋转」后的坐标。
 * 笔迹一律存源坐标，因此旋转、翻转、重新裁剪、切换图层与切换动画帧都不会让笔迹脱离画面。
 */

import type { CropRect, CropRotation, CropSize } from './crop-geometry'
import { rotationOutputSize } from './crop-geometry'

/** 二维仿射矩阵：x' = a·x + c·y + e，y' = b·x + d·y + f。 */
export interface AffineMatrix {
    /** x 轴向 x 轴的系数 */
    a: number
    /** x 轴向 y 轴的系数 */
    b: number
    /** y 轴向 x 轴的系数 */
    c: number
    /** y 轴向 y 轴的系数 */
    d: number
    /** x 方向平移 */
    e: number
    /** y 方向平移 */
    f: number
}

/** 绘制工具：画笔、马赛克、橡皮。裁剪由组件自己处理，不进入笔迹模型。 */
export type EditorTool = 'brush' | 'mosaic' | 'eraser'

/** 橡皮的擦除目标：擦成透明，或用白色覆盖。 */
export type EraserMode = 'transparent' | 'white'

/** 源坐标点。 */
export interface EditorPoint {
    /** 源图 x */
    x: number
    /** 源图 y */
    y: number
}

/** 一笔：点序列按源坐标记录。 */
export interface EditorStroke {
    /** 绘制工具 */
    tool: EditorTool
    /** 颜色，形如 #ff0000；马赛克与透明橡皮不使用该值 */
    color: string
    /** 线宽，单位为源图像素 */
    width: number
    /** 折线点 */
    points: EditorPoint[]
    /** 橡皮擦除方式；非橡皮时忽略 */
    eraserMode: EraserMode
    /** 马赛克颗粒边长，单位为源图像素；非马赛克时忽略 */
    mosaicSize: number
}

/** 图层：可见性与不透明度独立于笔迹，笔迹按帧存放。 */
export interface EditorLayer {
    /** 图层标识，背景层固定为 {@link backgroundLayerId} */
    id: string
    /** 是否可见 */
    visible: boolean
    /** 不透明度 0–1；背景层忽略该值 */
    opacity: number
}

/** 一帧：动图的每一帧各自持有一套笔迹。 */
export interface EditorFrame {
    /** 帧标识 */
    id: string
    /** 播放延时（毫秒） */
    delayMs: number
    /** 图层标识 → 该图层在本帧的笔迹 */
    ink: Record<string, EditorStroke[]>
}

/** 背景层标识：底图与原图擦除都挂在这一层。 */
export const backgroundLayerId = 'background'

/** 画笔默认颜色。 */
export const defaultBrushColor = '#ff3b30'

/** 马赛克颗粒的允许范围（源像素）。 */
export const mosaicSizeRange = { min: 4, max: 160 } as const

/** 单位矩阵。 */
const IDENTITY: AffineMatrix = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }

/** 马赛克取样来源。 */
export interface MosaicSource {
    /** 取样图（通常是当前帧的画面） */
    image: CanvasImageSource
    /** 取样图的源像素尺寸 */
    size: CropSize
}

/** 马赛克降采样画布缓存：按取样图与降采样尺寸两级缓存，避免每帧重建。 */
const mosaicCache = new WeakMap<CanvasImageSource, Map<string, HTMLCanvasElement>>()

/** 马赛克遮罩用的临时画布，按尺寸复用；同步绘制，不存在并发使用。 */
let scratchCanvas: HTMLCanvasElement | null = null

/**
 * 相乘：返回先应用 left、再应用 right 的复合矩阵。
 *
 * @param left 先应用的矩阵
 * @param right 后应用的矩阵
 * @returns 复合矩阵
 */
export function multiply(left: AffineMatrix, right: AffineMatrix): AffineMatrix {
    return {
        a: left.a * right.a + left.c * right.b,
        b: left.b * right.a + left.d * right.b,
        c: left.a * right.c + left.c * right.d,
        d: left.b * right.c + left.d * right.d,
        e: left.a * right.e + left.c * right.f + left.e,
        f: left.b * right.e + left.d * right.f + left.f,
    }
}

/**
 * 求逆矩阵。
 *
 * @param matrix 原矩阵
 * @returns 逆矩阵
 * @throws {Error} 矩阵不可逆时抛出
 */
export function invert(matrix: AffineMatrix): AffineMatrix {
    const det = matrix.a * matrix.d - matrix.b * matrix.c
    if (!Number.isFinite(det) || Math.abs(det) < 1e-9) {
        throw new Error('editor-core: matrix is not invertible')
    }
    return {
        a: matrix.d / det,
        b: -matrix.b / det,
        c: -matrix.c / det,
        d: matrix.a / det,
        e: (matrix.c * matrix.f - matrix.d * matrix.e) / det,
        f: (matrix.b * matrix.e - matrix.a * matrix.f) / det,
    }
}

/**
 * 用矩阵变换一个点。
 *
 * @param matrix 仿射矩阵
 * @param point 源坐标点
 * @returns 变换后的点
 */
export function applyMatrix(
    matrix: AffineMatrix,
    point: { x: number; y: number },
): { x: number; y: number } {
    return {
        x: matrix.a * point.x + matrix.c * point.y + matrix.e,
        y: matrix.b * point.x + matrix.d * point.y + matrix.f,
    }
}

/** 平移矩阵。 */
function translation(x: number, y: number): AffineMatrix {
    return { ...IDENTITY, e: x, f: y }
}

/** 旋转矩阵。 */
function rotationMatrix(radians: number): AffineMatrix {
    const cos = Math.cos(radians)
    const sin = Math.sin(radians)
    return { a: cos, b: sin, c: -sin, d: cos, e: 0, f: 0 }
}

/** 缩放矩阵。 */
function scaling(x: number, y: number): AffineMatrix {
    return { a: x, b: 0, c: 0, d: y, e: 0, f: 0 }
}

/**
 * 源坐标 → 显示坐标的矩阵：翻转与旋转的顺序与导出渲染完全一致。
 *
 * @param size 源图尺寸
 * @param rotation 顺时针旋转角度
 * @param flipH 是否水平翻转
 * @param flipV 是否垂直翻转
 * @param crop 裁剪框（显示坐标）；省略时以整图为画布
 * @returns 仿射矩阵
 */
export function editorMatrix(
    size: CropSize,
    rotation: CropRotation,
    flipH: boolean,
    flipV: boolean,
    crop?: CropRect,
): AffineMatrix {
    const display = rotationOutputSize(size, rotation)
    // 复合约定：multiply(left, right) 里 right 先作用于点，因此按「旋转 → 翻转 → 裁剪平移」逐层向左叠。
    let matrix = IDENTITY
    if (rotation === 90) {
        matrix = multiply(translation(display.width, 0), rotationMatrix(Math.PI / 2))
    } else if (rotation === 180) {
        matrix = multiply(translation(display.width, display.height), rotationMatrix(Math.PI))
    } else if (rotation === 270) {
        matrix = multiply(translation(0, display.height), rotationMatrix(-Math.PI / 2))
    }
    // 翻转发生在显示坐标里：90°/270° 下「水平翻转」依然是左右镜像，而不是上下镜像。
    if (flipH) {
        matrix = multiply(multiply(translation(display.width, 0), scaling(-1, 1)), matrix)
    }
    if (flipV) {
        matrix = multiply(multiply(translation(0, display.height), scaling(1, -1)), matrix)
    }
    if (crop) {
        matrix = multiply(translation(-crop.x, -crop.y), matrix)
    }
    return matrix
}

/**
 * 把矩阵写进 2D 上下文；调用方负责先 save / restore。
 *
 * @param context 2D 上下文
 * @param matrix 仿射矩阵
 * @returns 无
 */
function setMatrix(context: CanvasRenderingContext2D, matrix: AffineMatrix): void {
    context.setTransform(matrix.a, matrix.b, matrix.c, matrix.d, matrix.e, matrix.f)
}

/**
 * 创建一笔：统一补齐默认值，界面只关心用户改动过的字段。
 *
 * @param input 笔迹参数
 * @returns 新的笔迹
 */
export function createStroke(input: {
    /** 绘制工具 */
    tool: EditorTool
    /** 颜色 */
    color: string
    /** 线宽（源像素） */
    width: number
    /** 起点 */
    point: EditorPoint
    /** 橡皮擦除方式 */
    eraserMode?: EraserMode
    /** 马赛克颗粒 */
    mosaicSize?: number
}): EditorStroke {
    return {
        tool: input.tool,
        color: input.color,
        width: Math.max(0.5, input.width),
        points: [{ x: input.point.x, y: input.point.y }],
        eraserMode: input.eraserMode ?? 'transparent',
        mosaicSize: clampMosaicSize(input.mosaicSize ?? 24),
    }
}

/**
 * 把马赛克颗粒夹进允许范围。
 *
 * @param value 颗粒边长（源像素）
 * @returns 夹紧后的整数
 */
function clampMosaicSize(value: number): number {
    if (!Number.isFinite(value)) {
        return mosaicSizeRange.min
    }
    return Math.min(mosaicSizeRange.max, Math.max(mosaicSizeRange.min, Math.round(value)))
}

/**
 * 把图层不透明度夹进 0–1。
 *
 * @param value 原始值
 * @returns 夹紧后的不透明度
 */
export function clampOpacity(value: number): number {
    if (!Number.isFinite(value)) {
        return 1
    }
    return Math.min(1, Math.max(0, value))
}

/**
 * 计算降采样画布尺寸。
 *
 * @param size 源图尺寸
 * @param cell 颗粒边长（源像素）
 * @returns 降采样后的像素宽高，至少 1
 */
function mosaicGrid(size: CropSize, cell: number): { width: number; height: number } {
    const step = cell > 0 ? cell : mosaicSizeRange.min
    return {
        width: Math.max(1, Math.round(size.width / step)),
        height: Math.max(1, Math.round(size.height / step)),
    }
}

/**
 * 取（或创建）马赛克降采样画布。
 *
 * 只做一次降采样，再用 imageSmoothingEnabled=false 放大回去，得到方块化的画面。
 *
 * @param source 取样来源
 * @param cell 颗粒边长（源像素）
 * @returns 降采样画布；无 2D 上下文时为 null
 */
function mosaicCanvas(source: MosaicSource, cell: number): HTMLCanvasElement | null {
    const grid = mosaicGrid(source.size, cell)
    let byGrid = mosaicCache.get(source.image)
    if (!byGrid) {
        byGrid = new Map<string, HTMLCanvasElement>()
        mosaicCache.set(source.image, byGrid)
    }
    const key = `${String(grid.width)}x${String(grid.height)}`
    const cached = byGrid.get(key)
    if (cached) {
        return cached
    }
    const canvas = document.createElement('canvas')
    canvas.width = grid.width
    canvas.height = grid.height
    const context = canvas.getContext('2d')
    if (!context) {
        return null
    }
    context.imageSmoothingEnabled = true
    context.imageSmoothingQuality = 'medium'
    context.drawImage(source.image, 0, 0, grid.width, grid.height)
    byGrid.set(key, canvas)
    return canvas
}

/**
 * 取复用的遮罩临时画布。
 *
 * @param width 画布像素宽
 * @param height 画布像素高
 * @returns 已清空的画布；无 2D 上下文时为 null
 */
function scratch(width: number, height: number): CanvasRenderingContext2D | null {
    if (!scratchCanvas) {
        scratchCanvas = document.createElement('canvas')
    }
    if (scratchCanvas.width !== width) {
        scratchCanvas.width = width
    }
    if (scratchCanvas.height !== height) {
        scratchCanvas.height = height
    }
    const context = scratchCanvas.getContext('2d')
    if (!context) {
        return null
    }
    context.setTransform(1, 0, 0, 1, 0, 0)
    context.globalCompositeOperation = 'source-over'
    context.globalAlpha = 1
    context.clearRect(0, 0, width, height)
    return context
}

/**
 * 沿笔迹点序列铺一条折线路径；单点也要落一个圆点，否则点一下看不见。
 *
 * @param context 2D 上下文
 * @param stroke 笔迹
 * @returns 无
 */
function tracePath(context: CanvasRenderingContext2D, stroke: EditorStroke): void {
    const first = stroke.points[0]
    if (!first) {
        return
    }
    context.beginPath()
    context.moveTo(first.x, first.y)
    if (stroke.points.length === 1) {
        context.lineTo(first.x + 0.01, first.y)
        return
    }
    for (const point of stroke.points.slice(1)) {
        context.lineTo(point.x, point.y)
    }
}

/**
 * 画一笔马赛克：把降采样画面按笔迹形状裁出来贴在目标上。
 *
 * 用遮罩画布完成「只保留笔迹覆盖区域」，避免 clip() 只认填充路径的问题。
 *
 * @param context 目标 2D 上下文
 * @param stroke 马赛克笔迹
 * @param matrix 源坐标 → 目标画布坐标的矩阵
 * @param mosaic 取样来源
 * @returns 无
 */
function drawMosaicStroke(
    context: CanvasRenderingContext2D,
    stroke: EditorStroke,
    matrix: AffineMatrix,
    mosaic: MosaicSource,
): void {
    const pixels = mosaicCanvas(mosaic, clampMosaicSize(stroke.mosaicSize))
    if (!pixels) {
        return
    }
    const target = context.canvas
    const mask = scratch(target.width, target.height)
    if (!mask) {
        return
    }
    mask.imageSmoothingEnabled = false
    setMatrix(mask, matrix)
    mask.drawImage(pixels, 0, 0, mosaic.size.width, mosaic.size.height)
    mask.globalCompositeOperation = 'destination-in'
    mask.lineCap = 'round'
    mask.lineJoin = 'round'
    mask.lineWidth = Math.max(0.5, stroke.width)
    mask.strokeStyle = '#ffffff'
    tracePath(mask, stroke)
    mask.stroke()
    mask.globalCompositeOperation = 'source-over'
    context.save()
    context.setTransform(1, 0, 0, 1, 0, 0)
    context.globalCompositeOperation = 'source-over'
    context.drawImage(mask.canvas, 0, 0)
    context.restore()
}

/**
 * 按源坐标绘制全部笔迹。
 *
 * 透明橡皮使用 destination-out，只擦掉当前目标上的已有像素；
 * 白底橡皮与画笔一样走 source-over，因此会盖住下层内容。
 *
 * @param context 2D 上下文（已按目标画布尺寸建好）
 * @param strokes 笔迹列表
 * @param matrix 源坐标 → 目标画布坐标的矩阵
 * @param mosaic 马赛克取样来源；省略时马赛克笔迹被跳过
 * @returns 无
 */
export function drawStrokes(
    context: CanvasRenderingContext2D,
    strokes: readonly EditorStroke[],
    matrix: AffineMatrix,
    mosaic?: MosaicSource | null,
): void {
    for (const stroke of strokes) {
        if (stroke.points.length === 0) {
            continue
        }
        if (stroke.tool === 'mosaic') {
            if (mosaic) {
                drawMosaicStroke(context, stroke, matrix, mosaic)
            }
            continue
        }
        context.save()
        setMatrix(context, matrix)
        context.lineCap = 'round'
        context.lineJoin = 'round'
        context.lineWidth = Math.max(0.5, stroke.width)
        if (stroke.tool === 'eraser') {
            if (stroke.eraserMode === 'white') {
                context.globalCompositeOperation = 'source-over'
                context.strokeStyle = '#ffffff'
            } else {
                context.globalCompositeOperation = 'destination-out'
                context.strokeStyle = '#000000'
            }
        } else {
            context.globalCompositeOperation = 'source-over'
            context.strokeStyle = stroke.color
        }
        tracePath(context, stroke)
        context.stroke()
        context.restore()
    }
}

/**
 * 把某一图层的笔迹画进预览画布。
 * @param context 2D 上下文
 * @param strokes 笔迹列表
 * @param size 源图尺寸
 * @param rotation 旋转角度
 * @param flipH 是否水平翻转
 * @param flipV 是否垂直翻转
 * @param cssScale 显示像素 / 源像素 的缩放系数
 * @param mosaic 马赛克取样来源
 * @returns 无
 */
export function paintStrokeLayer(
    context: CanvasRenderingContext2D,
    strokes: readonly EditorStroke[],
    size: CropSize,
    rotation: CropRotation,
    flipH: boolean,
    flipV: boolean,
    cssScale: number,
    mosaic?: MosaicSource | null,
): void {
    drawStrokes(
        context,
        strokes,
        previewMatrix(size, rotation, flipH, flipV, cssScale * devicePixelRatio()),
        mosaic,
    )
}

/** 预览画布矩阵：缩放放在显示变换之后，旋转的平移量才不会漏乘。 */
/**
 * 预览画布矩阵：源坐标 → 预览画布像素坐标。
 * @param size 源图尺寸
 * @param rotation 旋转角度
 * @param flipH 是否水平翻转
 * @param flipV 是否垂直翻转
 * @param ratio 预览像素 / 源像素
 * @returns 仿射矩阵
 */
export function previewMatrix(
    size: CropSize,
    rotation: CropRotation,
    flipH: boolean,
    flipV: boolean,
    ratio: number,
): AffineMatrix {
    return multiply(scaling(ratio, ratio), editorMatrix(size, rotation, flipH, flipV))
}

/**
 * 输出画布矩阵：先按裁剪平移，再按输出比例缩放，导出与缩略估算共用。
 *
 * @param size 源图尺寸
 * @param rotation 旋转角度
 * @param flipH 是否水平翻转
 * @param flipV 是否垂直翻转
 * @param crop 裁剪框（显示坐标）
 * @param scale 输出像素 / 裁剪像素，默认 1
 * @returns 源坐标 → 输出画布坐标的矩阵
 */
export function outputMatrix(
    size: CropSize,
    rotation: CropRotation,
    flipH: boolean,
    flipV: boolean,
    crop?: CropRect,
    scale = 1,
): AffineMatrix {
    const matrix = editorMatrix(size, rotation, flipH, flipV, crop)
    // 缩放作用在裁剪平移之后，因此放在乘法左侧（矩阵从右往左应用）。
    return scale === 1 ? matrix : multiply(scaling(scale, scale), matrix)
}

/** 参与导出的图层：属性 + 该帧的笔迹。 */
export interface EditorRenderLayer {
    /** 图层属性 */
    layer: EditorLayer
    /** 该图层的笔迹 */
    strokes: readonly EditorStroke[]
    /** 是否为背景层：直接作用在底图上 */
    background: boolean
}

/**
 * 按当前旋转、翻转、裁剪与图层渲染最终输出画布。
 *
 * 背景层与底图共用一块画布，因此透明橡皮能把画面擦成真正透明；
 * 其余图层各自渲染后用不透明度合成，擦除不会穿透到下层。
 *
 * @param options 渲染参数
 * @returns 输出画布
 * @throws {Error} 缺少 2D 上下文时抛出
 */
export function renderEditorOutput(options: {
    /** 源图 */
    image: CanvasImageSource
    /** 源图尺寸 */
    size: CropSize
    /** 旋转角度 */
    rotation: CropRotation
    /** 是否水平翻转 */
    flipH: boolean
    /** 是否垂直翻转 */
    flipV: boolean
    /** 裁剪框（显示坐标） */
    crop: CropRect
    /** 图层（自底向上） */
    layers: readonly EditorRenderLayer[]
    /** 需要先铺的底色；透明输出时为 null */
    background: string | null
    /** 输出像素 / 裁剪像素；小于 1 时用于体积估算，默认 1 表示原尺寸 */
    scale?: number
}): HTMLCanvasElement {
    const { image, size, rotation, flipH, flipV, crop, layers, background } = options
    const scale = options.scale && options.scale > 0 ? options.scale : 1
    const matrix = outputMatrix(size, rotation, flipH, flipV, crop, scale)
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(crop.width * scale))
    canvas.height = Math.max(1, Math.round(crop.height * scale))
    const context = canvas.getContext('2d')
    if (!context) {
        throw new Error('editor-core: 2d context unavailable')
    }
    context.imageSmoothingEnabled = true
    context.imageSmoothingQuality = 'high'
    if (background !== null) {
        context.fillStyle = background
        context.fillRect(0, 0, canvas.width, canvas.height)
    }
    const source: MosaicSource = { image, size }
    const bottom = layers.find((entry) => entry.background)
    if (!bottom || bottom.layer.visible) {
        setMatrix(context, matrix)
        context.drawImage(image, 0, 0, size.width, size.height)
        setMatrix(context, IDENTITY)
    }
    if (bottom && bottom.layer.visible) {
        drawStrokes(context, bottom.strokes, matrix, source)
    }
    for (const entry of layers) {
        if (entry.background || !entry.layer.visible || entry.strokes.length === 0) {
            continue
        }
        const temp = document.createElement('canvas')
        temp.width = canvas.width
        temp.height = canvas.height
        const tempContext = temp.getContext('2d')
        if (!tempContext) {
            continue
        }
        drawStrokes(tempContext, entry.strokes, matrix, source)
        context.globalAlpha = clampOpacity(entry.layer.opacity)
        context.setTransform(1, 0, 0, 1, 0, 0)
        context.drawImage(temp, 0, 0)
    }
    context.globalAlpha = 1
    return canvas
}

/**
 * 浏览器像素比，Node 环境下退化为 1。
 *
 * @returns 像素比
 */
export function devicePixelRatio(): number {
    return typeof window === 'undefined' ? 1 : window.devicePixelRatio || 1
}

/**
 * 把画布编码成 Blob。
 *
 * @param canvas 输出画布
 * @param type MIME 类型
 * @param quality 质量系数；PNG 传 undefined
 * @returns 编码结果
 * @throws {Error} 编码失败时抛出
 */
export function canvasToBlob(
    canvas: HTMLCanvasElement,
    type: string,
    quality: number | undefined,
): Promise<Blob> {
    return new Promise<Blob>((resolve, reject) => {
        canvas.toBlob(
            (blob) => {
                if (blob) {
                    resolve(blob)
                } else {
                    reject(new Error('editor-core: encode failed'))
                }
            },
            type,
            quality,
        )
    })
}
