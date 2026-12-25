/**
 * 图片类节点的自然尺寸读取。
 *
 * 查看器既可能渲染 <img>，也可能在动图逐帧播放时渲染 <canvas>。
 * 原生 <img> 用 naturalWidth/naturalHeight，<canvas> 用 width/height 属性，
 * 调用方不需要为两种根节点各写一套。
 */

/**
 * 读取节点的自然宽度。
 *
 * @param element 图片或画布节点
 * @returns 自然宽度（像素）；节点缺失或类型不符时为 0
 */
export function naturalWidthOf(element: HTMLElement | null | undefined): number {
    if (element instanceof HTMLImageElement) {
        return element.naturalWidth
    }
    if (element instanceof HTMLCanvasElement) {
        return element.width
    }
    return 0
}

/**
 * 读取节点的自然高度。
 *
 * @param element 图片或画布节点
 * @returns 自然高度（像素）；节点缺失或类型不符时为 0
 */
export function naturalHeightOf(element: HTMLElement | null | undefined): number {
    if (element instanceof HTMLImageElement) {
        return element.naturalHeight
    }
    if (element instanceof HTMLCanvasElement) {
        return element.height
    }
    return 0
}
