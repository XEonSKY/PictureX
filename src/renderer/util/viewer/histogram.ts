/** 直方图：每条通道各 256 桶，附带全局峰值用于归一化。 */
export interface Histogram {
    /** 红通道计数 */
    readonly red: readonly number[]
    /** 绿通道计数 */
    readonly green: readonly number[]
    /** 蓝通道计数 */
    readonly blue: readonly number[]
    /** 亮度计数（0.2126R + 0.7152G + 0.0722B） */
    readonly luma: readonly number[]
    /** 四条通道里的最大计数，绘制时用它归一化 */
    readonly peak: number
}

/** 取样点的像素值。 */
export interface PixelSample {
    /** 红 0–255 */
    readonly r: number
    /** 绿 0–255 */
    readonly g: number
    /** 蓝 0–255 */
    readonly b: number
    /** 透明度 0–255 */
    readonly a: number
}

/** 直方图桶数：8 位通道固定 256。 */
const BINS = 256

/**
 * 由 RGBA 像素数据统计直方图。
 *
 * 输入取自 canvas 的 ImageData.data（每像素 4 字节）；不读取 DOM，
 * 因此可以在测试里用合成数据直接验证。
 *
 * @param data RGBA 字节
 * @param bins 桶数，缺省 256
 * @returns 四条通道的计数与峰值
 * @throws {RangeError} bins 不是 1–256 的整数时抛出
 */
export function histogramFromRgba(data: Uint8ClampedArray, bins = BINS): Histogram {
    if (!Number.isInteger(bins) || bins < 1 || bins > BINS) {
        throw new RangeError('直方图桶数必须是 1–256 的整数')
    }
    const direct = bins === BINS
    const scale = (value: number): number =>
        direct ? value : Math.min(bins - 1, Math.floor((value * bins) / BINS))
    const red = new Array<number>(bins).fill(0)
    const green = new Array<number>(bins).fill(0)
    const blue = new Array<number>(bins).fill(0)
    const luma = new Array<number>(bins).fill(0)
    for (let i = 0; i < data.length; i += 4) {
        const r = data[i] ?? 0
        const g = data[i + 1] ?? 0
        const b = data[i + 2] ?? 0
        const ri = scale(r)
        const gi = scale(g)
        const bi = scale(b)
        const y = Math.round(0.2126 * r + 0.7152 * g + 0.0722 * b)
        const yi = scale(y)
        red[ri] = (red[ri] ?? 0) + 1
        green[gi] = (green[gi] ?? 0) + 1
        blue[bi] = (blue[bi] ?? 0) + 1
        luma[yi] = (luma[yi] ?? 0) + 1
    }
    let peak = 1
    for (let i = 0; i < bins; i += 1) {
        const r = red[i] ?? 0
        const g = green[i] ?? 0
        const b = blue[i] ?? 0
        const y = luma[i] ?? 0
        if (r > peak) peak = r
        if (g > peak) peak = g
        if (b > peak) peak = b
        if (y > peak) peak = y
    }
    return { red, green, blue, luma, peak }
}

/**
 * 取某个像素的 RGBA。
 *
 * @param data RGBA 字节
 * @param width 图像宽度（像素）
 * @param x 横坐标（0 起）
 * @param y 纵坐标（0 起）
 * @returns 像素值；越界时返回 null
 */
export function pixelAt(
    data: Uint8ClampedArray,
    width: number,
    x: number,
    y: number,
): PixelSample | null {
    if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || width <= 0) {
        return null
    }
    const offset = (y * width + x) * 4
    if (offset + 3 >= data.length) {
        return null
    }
    return {
        r: data[offset] ?? 0,
        g: data[offset + 1] ?? 0,
        b: data[offset + 2] ?? 0,
        a: data[offset + 3] ?? 0,
    }
}
