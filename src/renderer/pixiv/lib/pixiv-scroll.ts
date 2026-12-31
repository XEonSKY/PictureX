/**
 * 判断滚动事件是否已超过折叠头部所需的纵向偏移。
 *
 * 只响应纵向可滚动区域：头部内的横向滚动条（相关画师、标签）不触发折叠。
 *
 * @param event 捕获到的滚动事件
 * @param threshold 触发折叠的最小纵向偏移（像素）
 * @returns 应折叠头部时为 true
 */
export function isHeaderCompactScroll(event: Event, threshold = 24): boolean {
    const target = event.target
    if (!(target instanceof HTMLElement)) {
        return false
    }
    if (target.scrollHeight <= target.clientHeight + 4) {
        return false
    }
    return target.scrollTop > threshold
}
