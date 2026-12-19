/**
 * 视频时间轴的纯函数集合。
 *
 * 这里只做数值换算，不依赖 DOM、组件状态或 i18n，便于单元测试覆盖边界值。
 */

/**
 * 把毫秒格式化成 `m:ss` 或 `h:mm:ss`。
 *
 * @param milliseconds 毫秒
 * @returns 时间文本；非法值或非正数返回 `0:00`
 */
export function formatClock(milliseconds: number): string {
    if (!Number.isFinite(milliseconds) || milliseconds <= 0) {
        return '0:00'
    }
    const total = Math.floor(milliseconds / 1000)
    const seconds = total % 60
    const minutes = Math.floor(total / 60) % 60
    const hours = Math.floor(total / 3600)
    const padded = String(seconds).padStart(2, '0')
    if (hours > 0) {
        return hours + ':' + String(minutes).padStart(2, '0') + ':' + padded
    }
    return String(minutes) + ':' + padded
}

/**
 * 把毫秒进度换算成 0~100 的百分比并夹紧。
 *
 * @param valueMs 当前进度（毫秒）
 * @param durationMs 总时长（毫秒）
 * @returns 百分比；时长非法或非正数时返回 0
 */
export function toPercent(valueMs: number, durationMs: number): number {
    if (!Number.isFinite(durationMs) || durationMs <= 0 || !Number.isFinite(valueMs)) {
        return 0
    }
    return Math.min(100, Math.max(0, (valueMs / durationMs) * 100))
}

/**
 * 计算悬停比例落在哪个时间桶。
 *
 * 比例先夹紧到 0~1 再按桶粒度向下取整：同一桶内只请求一次画面帧。
 *
 * @param ratio 悬停位置比例
 * @param durationMs 总时长（毫秒）
 * @param bucketMs 桶粒度（毫秒）
 * @returns 时间桶序号；参数非法时返回 0
 */
export function frameBucketAt(ratio: number, durationMs: number, bucketMs: number): number {
    if (
        !Number.isFinite(ratio) ||
        !Number.isFinite(durationMs) ||
        durationMs <= 0 ||
        !Number.isFinite(bucketMs) ||
        bucketMs <= 0
    ) {
        return 0
    }
    const clamped = Math.min(1, Math.max(0, ratio))
    return Math.max(0, Math.floor((clamped * durationMs) / bucketMs))
}

/**
 * 把指针横坐标换算成进度条上的比例。
 *
 * @param clientX 指针横坐标
 * @param rectLeft 进度条左边界
 * @param rectWidth 进度条宽度
 * @returns 夹紧到 0~1 的比例；宽度非法时返回 0
 */
export function pointerRatio(clientX: number, rectLeft: number, rectWidth: number): number {
    if (!Number.isFinite(rectWidth) || rectWidth <= 0 || !Number.isFinite(clientX)) {
        return 0
    }
    return Math.min(1, Math.max(0, (clientX - rectLeft) / rectWidth))
}
