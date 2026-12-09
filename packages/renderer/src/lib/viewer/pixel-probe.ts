/** 取样结果：图片自然坐标与 RGBA。 */
export interface PixelProbeSample {
    /** 原图横坐标（0 起） */
    readonly x: number
    /** 原图纵坐标（0 起） */
    readonly y: number
    /** 红 0–255 */
    readonly r: number
    /** 绿 0–255 */
    readonly g: number
    /** 蓝 0–255 */
    readonly b: number
    /** 透明度 0–255 */
    readonly a: number
}

/**
 * 把显示矩形上的指针位置换算成原图像素坐标。
 *
 * 图片可能被 CSS 缩放或变换，因此用 getBoundingClientRect 的相对比例反推自然坐标；
 * 越界（指针在图片外）返回 null。
 *
 * @param rect 图片当前的显示矩形
 * @param natural 图片自然尺寸
 * @param clientX 指针视口横坐标
 * @param clientY 指针视口纵坐标
 * @returns 原图像素坐标；越界时为 null
 */
export function mapToImagePixel(
    rect: { left: number; top: number; width: number; height: number },
    natural: { width: number; height: number },
    clientX: number,
    clientY: number,
): { x: number; y: number } | null {
    if (rect.width <= 0 || rect.height <= 0 || natural.width <= 0 || natural.height <= 0) {
        return null
    }
    const ratioX = (clientX - rect.left) / rect.width
    const ratioY = (clientY - rect.top) / rect.height
    if (ratioX < 0 || ratioX >= 1 || ratioY < 0 || ratioY >= 1) {
        return null
    }
    const x = Math.min(natural.width - 1, Math.floor(ratioX * natural.width))
    const y = Math.min(natural.height - 1, Math.floor(ratioY * natural.height))
    return { x, y }
}

/** 采样画布：按原图尺寸绘制，取样时直接读像素。 */
export interface ProbeSurface {
    /** 画布宽度（原图像素） */
    readonly width: number
    /** 画布高度 */
    readonly height: number
    /** 读取某像素 */
    readonly read: (x: number, y: number) => PixelProbeSample
}

/**
 * 把像素数据包装成取样函数。
 *
 * 与 canvas 解耦，测试里可以直接喂合成 RGBA 数据。
 *
 * @param data RGBA 字节
 * @param width 图像宽度
 * @param height 图像高度
 * @returns 采样表面
 */
export function probeSurface(data: Uint8ClampedArray, width: number, height: number): ProbeSurface {
    return {
        width,
        height,
        read: (x, y) => {
            const offset = (y * width + x) * 4
            return {
                x,
                y,
                r: data[offset] ?? 0,
                g: data[offset + 1] ?? 0,
                b: data[offset + 2] ?? 0,
                a: data[offset + 3] ?? 0,
            }
        },
    }
}
