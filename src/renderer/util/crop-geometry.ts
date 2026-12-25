import { clamp } from 'es-toolkit'

/**
 * 图片裁剪几何算法：全部为纯函数，不依赖 DOM，可在 Node 环境直接测试。
 *
 * 坐标系约定：
 * - 「源坐标」以原图像素为单位，原点在图像左上角；
 * - 「显示坐标」是把原图先按 flipH / flipV 翻转、再顺时针旋转 rotation 之后的坐标系，
 *   尺寸由 {@link rotationOutputSize} 给出；
 * - 裁剪框一律使用正数宽高，允许浮点，取整交给渲染层，避免多次交互累积误差。
 */

/** 裁剪框，单位为源图像素。 */
export interface CropRect {
    /** 左上角横坐标。 */
    x: number
    /** 左上角纵坐标。 */
    y: number
    /** 宽度，恒为正。 */
    width: number
    /** 高度，恒为正。 */
    height: number
}

/** 裁剪比例预设。 */
export type CropAspect = 'free' | 'original' | 'square' | 'fourThree' | 'sixteenNine'

/** 图像或画布尺寸。 */
export interface CropSize {
    /** 宽度（像素）。 */
    width: number
    /** 高度（像素）。 */
    height: number
}

/** 缩放锚点：居中或保持左上角。 */
export type CropAnchor = 'center' | 'topLeft'

/** 裁剪框手柄方位。 */
export type CropHandle = 'nw' | 'ne' | 'sw' | 'se' | 'n' | 's' | 'w' | 'e'

/** 旋转变换档位。 */
export type CropRotation = 0 | 90 | 180 | 270

/** 最小边长度（像素），图像本身更小时以图像边长为上限。 */
const MIN_SIZE = 8

/**
 * 把数值限制在闭区间内，非有限值退回下界。
 *
 * @param value 原始数值
 * @param min 下界
 * @param max 上界
 * @returns 限制后的数值
 */
function clampNumber(value: number, min: number, max: number): number {
    if (!Number.isFinite(value)) {
        return min
    }
    if (max <= min) {
        return min
    }
    return clamp(value, min, max)
}

/**
 * 取图像某一边允许的最小长度：正常情况为 8px，图像更小时退化为图像边长。
 *
 * @param length 该方向的图像边长
 * @returns 最小长度
 */
function minLength(length: number): number {
    return Math.min(MIN_SIZE, Math.max(0, length))
}

/**
 * 把裁剪框夹回图像内：宽高取正数并满足最小边长，位置不越界。
 *
 * @param rect 待夹取的裁剪框
 * @param bounds 图像尺寸（源坐标）
 * @returns 新的裁剪框，宽高恒为正且完全位于图像内
 */
export function clampRect(rect: CropRect, bounds: CropSize): CropRect {
    const width = Math.max(0, bounds.width)
    const height = Math.max(0, bounds.height)
    const minW = minLength(width)
    const minH = minLength(height)
    const size = {
        width: clampNumber(Math.abs(rect.width), minW, width),
        height: clampNumber(Math.abs(rect.height), minH, height),
    }
    return {
        x: clampNumber(rect.x, 0, width - size.width),
        y: clampNumber(rect.y, 0, height - size.height),
        width: size.width,
        height: size.height,
    }
}

/**
 * 计算比例预设对应的宽高比（宽 / 高）。
 *
 * @param aspect 比例预设
 * @param image 图像尺寸
 * @returns 宽高比；free 或图像尺寸非法时返回 null
 */
function ratioFor(aspect: CropAspect, image: CropSize): number | null {
    if (image.width <= 0 || image.height <= 0) {
        return null
    }
    switch (aspect) {
        case 'free':
            return null
        case 'original':
            return image.width / image.height
        case 'square':
            return 1
        case 'fourThree':
            return 4 / 3
        case 'sixteenNine':
            return 16 / 9
        default:
            return null
    }
}

/**
 * 求该比例下的最大居中裁剪框；free 返回整图。
 *
 * @param aspect 比例预设
 * @param image 图像尺寸
 * @returns 居中裁剪框
 */
export function rectForAspect(aspect: CropAspect, image: CropSize): CropRect {
    const width = Math.max(0, image.width)
    const height = Math.max(0, image.height)
    const ratio = ratioFor(aspect, image)
    if (ratio === null) {
        return clampRect({ x: 0, y: 0, width, height }, image)
    }
    let fitWidth = width
    let fitHeight = fitWidth / ratio
    if (fitHeight > height) {
        fitHeight = height
        fitWidth = fitHeight * ratio
    }
    return {
        x: (width - fitWidth) / 2,
        y: (height - fitHeight) / 2,
        width: fitWidth,
        height: fitHeight,
    }
}

/**
 * 把裁剪框调整到指定比例，并夹回图像内。
 *
 * 居中锚点保持框中心不动；左上锚点保持左上角不动。取「刚好容纳原框」的最短边，
 * 因此切换比例时框只会放大到能覆盖当前选择，不会缩小丢失已选内容。
 *
 * @param rect 当前裁剪框
 * @param aspect 目标比例
 * @param image 图像尺寸
 * @param anchor 缩放锚点
 * @returns 调整后的裁剪框
 */
export function applyAspect(
    rect: CropRect,
    aspect: CropAspect,
    image: CropSize,
    anchor: CropAnchor,
): CropRect {
    const ratio = ratioFor(aspect, image)
    const current = clampRect(rect, image)
    if (ratio === null) {
        return current
    }
    const width = Math.max(0, image.width)
    const height = Math.max(0, image.height)
    let nextWidth = Math.min(width, Math.max(current.width, current.height * ratio, 0))
    let nextHeight = nextWidth / ratio
    if (nextHeight > height) {
        nextHeight = height
        nextWidth = nextHeight * ratio
    }
    const x = anchor === 'center' ? current.x + (current.width - nextWidth) / 2 : current.x
    const y = anchor === 'center' ? current.y + (current.height - nextHeight) / 2 : current.y
    return {
        x: clampNumber(x, 0, width - nextWidth),
        y: clampNumber(y, 0, height - nextHeight),
        width: nextWidth,
        height: nextHeight,
    }
}

/**
 * 从某个手柄拖动 (dx, dy) 后得到的新裁剪框。
 * 比例不为 free 时先取宽高两个候选中的较大者，再把尺寸压回图像范围。
 * @param rect 起始裁剪框
 * @param handle 被拖动的手柄
 * @param dx 水平位移（源像素，右为正）
 * @param dy 垂直位移（源像素，下为正）
 * @param image 图像尺寸
 * @param aspect 比例约束
 * @returns 新的裁剪框
 */
export function resizeRect(
    rect: CropRect,
    handle: CropHandle,
    dx: number,
    dy: number,
    image: CropSize,
    aspect: CropAspect,
): CropRect {
    const current = clampRect(rect, image)
    const right = current.x + current.width
    const bottom = current.y + current.height
    const ratio = ratioFor(aspect, image)
    const minW = minLength(Math.max(0, image.width))
    const minH = minLength(Math.max(0, image.height))
    const west = handle === 'nw' || handle === 'w' || handle === 'sw'
    const east = handle === 'ne' || handle === 'e' || handle === 'se'
    const north = handle === 'nw' || handle === 'n' || handle === 'ne'
    const south = handle === 'sw' || handle === 's' || handle === 'se'

    if (ratio === null) {
        const left = west ? clampNumber(current.x + dx, 0, right - minW) : current.x
        const top = north ? clampNumber(current.y + dy, 0, bottom - minH) : current.y
        const nextRight = east ? clampNumber(right + dx, left + minW, image.width) : right
        const nextBottom = south ? clampNumber(bottom + dy, top + minH, image.height) : bottom
        return {
            x: left,
            y: top,
            width: nextRight - left,
            height: nextBottom - top,
        }
    }

    const isCorner = (west || east) && (north || south)
    if (isCorner) {
        // 角手柄：以对角为锚点，两个方向的候选尺寸取较大者。
        const anchorX = west ? right : current.x
        const anchorY = north ? bottom : current.y
        const byWidth = Math.abs(west ? current.width - dx : current.width + dx)
        const byHeight = Math.abs(north ? current.height - dy : current.height + dy) * ratio
        const maxWidth = west ? anchorX : image.width - anchorX
        const maxHeight = north ? anchorY : image.height - anchorY
        let nextWidth = Math.min(Math.max(byWidth, byHeight), maxWidth, maxHeight * ratio)
        if (nextWidth < minW) {
            nextWidth = Math.min(minW, maxWidth, maxHeight * ratio)
        }
        const nextHeight = nextWidth / ratio
        return {
            x: west ? anchorX - nextWidth : anchorX,
            y: north ? anchorY - nextHeight : anchorY,
            width: nextWidth,
            height: nextHeight,
        }
    }

    if (east || west) {
        // 左右边手柄：锚定对边，纵向保持中心。
        const anchorX = east ? current.x : right
        const maxWidth = east ? image.width - anchorX : anchorX
        let nextWidth = Math.abs(east ? current.width + dx : current.width - dx)
        nextWidth = Math.min(Math.max(nextWidth, minW), maxWidth, image.height * ratio)
        const nextHeight = nextWidth / ratio
        const centerY = current.y + current.height / 2
        return {
            x: east ? anchorX : anchorX - nextWidth,
            y: clampNumber(centerY - nextHeight / 2, 0, image.height - nextHeight),
            width: nextWidth,
            height: nextHeight,
        }
    }

    // 上下边手柄：锚定对边，横向保持中心。
    const anchorY = south ? current.y : bottom
    const maxHeight = south ? image.height - anchorY : anchorY
    let nextHeight = Math.abs(south ? current.height + dy : current.height - dy)
    nextHeight = Math.min(Math.max(nextHeight, minH), maxHeight, image.width / ratio)
    const nextWidth = nextHeight * ratio
    const centerX = current.x + current.width / 2
    return {
        x: clampNumber(centerX - nextWidth / 2, 0, image.width - nextWidth),
        y: south ? anchorY : anchorY - nextHeight,
        width: nextWidth,
        height: nextHeight,
    }
}

/**
 * 平移裁剪框，尺寸不变，位置夹在图像内。
 *
 * @param rect 起始裁剪框
 * @param dx 水平位移（源像素，右为正）
 * @param dy 垂直位移（源像素，下为正）
 * @param image 图像尺寸
 * @returns 平移后的裁剪框
 */
export function moveRect(rect: CropRect, dx: number, dy: number, image: CropSize): CropRect {
    const current = clampRect(rect, image)
    return {
        x: clampNumber(current.x + dx, 0, Math.max(0, image.width) - current.width),
        y: clampNumber(current.y + dy, 0, Math.max(0, image.height) - current.height),
        width: current.width,
        height: current.height,
    }
}

/**
 * 计算旋转后的显示尺寸：90° 与 270° 交换宽高。
 *
 * @param image 原图尺寸
 * @param rotation 顺时针旋转角度
 * @returns 旋转后画布尺寸
 */
export function rotationOutputSize(image: CropSize, rotation: CropRotation): CropSize {
    const width = Math.max(0, image.width)
    const height = Math.max(0, image.height)
    if (rotation === 90 || rotation === 270) {
        return { width: height, height: width }
    }
    return { width, height }
}

/**
 * 把显示坐标下的点还原为原图像素坐标。
 *
 * 还原顺序与渲染顺序相反：先按旋转角度反解，再在原始坐标系里撤销翻转。
 *
 * @param x 显示坐标横坐标
 * @param y 显示坐标纵坐标
 * @param image 原图尺寸
 * @param rotation 顺时针旋转角度
 * @param flipH 是否水平翻转
 * @param flipV 是否垂直翻转
 * @returns 原图像素坐标
 */
function toOriginalPoint(
    x: number,
    y: number,
    image: CropSize,
    rotation: CropRotation,
    flipH: boolean,
    flipV: boolean,
): { x: number; y: number } {
    const width = image.width
    const height = image.height
    let sourceX = x
    let sourceY = y
    if (rotation === 90) {
        sourceX = y
        sourceY = height - x
    } else if (rotation === 180) {
        sourceX = width - x
        sourceY = height - y
    } else if (rotation === 270) {
        sourceX = width - y
        sourceY = x
    }
    if (flipH) {
        sourceX = width - sourceX
    }
    if (flipV) {
        sourceY = height - sourceY
    }
    return { x: sourceX, y: sourceY }
}

/**
 * 把显示坐标下的裁剪框映射回原图像素坐标，供 canvas 绘制时使用。
 * 四个角还原后取包围盒，因此 90°/270° 时返回的宽高与传入框互换。
 * @param rect 显示坐标下的裁剪框
 * @param image 原图尺寸
 * @param rotation 顺时针旋转角度
 * @param flipH 是否水平翻转
 * @param flipV 是否垂直翻转
 * @returns 原图像素坐标下的裁剪框
 */
export function mapCropToOutput(
    rect: CropRect,
    image: CropSize,
    rotation: CropRotation,
    flipH: boolean,
    flipV: boolean,
): CropRect {
    const display = rotationOutputSize(image, rotation)
    const bounds = display.width > 0 && display.height > 0 ? display : image
    const current = clampRect(rect, bounds)
    const corners = [
        toOriginalPoint(current.x, current.y, image, rotation, flipH, flipV),
        toOriginalPoint(current.x + current.width, current.y, image, rotation, flipH, flipV),
        toOriginalPoint(current.x, current.y + current.height, image, rotation, flipH, flipV),
        toOriginalPoint(
            current.x + current.width,
            current.y + current.height,
            image,
            rotation,
            flipH,
            flipV,
        ),
    ]
    const xs = corners.map((corner) => corner.x)
    const ys = corners.map((corner) => corner.y)
    const left = Math.min(...xs)
    const top = Math.min(...ys)
    return {
        x: left,
        y: top,
        width: Math.max(...xs) - left,
        height: Math.max(...ys) - top,
    }
}
