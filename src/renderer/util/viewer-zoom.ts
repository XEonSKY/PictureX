/**
 * 查看器缩放与平移的公共边界。
 *
 * 相册查看器与外部文件查看器共用同一套手感：5%~2000%、乘法步进，
 * 平移量始终钳在内容边界内，避免放大后把图片拖出视野。
 */

/** 缩放下限：5%。 */
export const MIN_VIEWER_SCALE = 0.05

/** 缩放上限：2000%。 */
export const MAX_VIEWER_SCALE = 20

/** 滚轮、按钮与快捷键共用的乘法步进。 */
export const VIEWER_ZOOM_FACTOR = 1.2

/**
 * 把缩放倍率钳在 5%~2000% 之间。
 *
 * 乘法步进会累积浮点噪声，这里统一保留三位小数，百分比显示才稳定。
 *
 * @param value 目标倍率
 * @returns 钳位后的倍率；非法输入按 1 处理
 */
export function clampViewerScale(value: number): number {
    if (!Number.isFinite(value)) {
        return 1
    }
    const clamped = Math.min(MAX_VIEWER_SCALE, Math.max(MIN_VIEWER_SCALE, value))
    return Math.round(clamped * 1000) / 1000
}

/**
 * 按乘法因子缩放。
 *
 * @param scale 当前倍率
 * @param factor 大于 1 放大、小于 1 缩小
 * @returns 钳位后的新倍率
 */
export function stepViewerScale(scale: number, factor: number): number {
    return clampViewerScale(scale * factor)
}

/**
 * 计算单轴可平移的上限。
 *
 * 内容比视口小时没有可移动空间；放大后上限是两者差的一半（图片居中布局）。
 *
 * @param contentLength 内容在该轴上的实际长度（已含缩放）
 * @param viewportLength 视口在该轴上的长度
 * @returns 可平移的绝对值上限
 */
export function viewerPanLimit(contentLength: number, viewportLength: number): number {
    if (!Number.isFinite(contentLength) || !Number.isFinite(viewportLength)) {
        return 0
    }
    return Math.max(0, (contentLength - viewportLength) / 2)
}

/**
 * 把单轴平移量钳在内容边界内。
 *
 * @param offset 目标平移量
 * @param contentLength 内容在该轴上的实际长度（已含缩放）
 * @param viewportLength 视口在该轴上的长度
 * @returns 钳位后的平移量
 */
export function clampViewerPan(
    offset: number,
    contentLength: number,
    viewportLength: number,
): number {
    if (!Number.isFinite(offset)) {
        return 0
    }
    const limit = viewerPanLimit(contentLength, viewportLength)
    return Math.min(limit, Math.max(-limit, offset))
}
