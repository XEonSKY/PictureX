/**
 * 把 Tab 焦点限制在容器内部循环。
 *
 * 模态查看器与对话框必须满足：Tab 走到底回到第一个可聚焦元素，Shift+Tab 反向同理；
 * 焦点在容器外时也要收回来，否则读屏用户会跑到背后的网格上。
 */

/** 可作为 Tab 落点的元素选择器。 */
const FOCUSABLE_SELECTOR =
    'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

/**
 * 收集容器内当前可见的可聚焦元素。
 *
 * @param root 容器节点
 * @returns 可聚焦元素，按 DOM 顺序
 */
function focusablesIn(root: HTMLElement): HTMLElement[] {
    return [...root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)].filter(
        (element) => element.offsetParent !== null,
    )
}

/**
 * 处理容器的 Tab 键：在首尾之间循环。
 *
 * @param root 容器节点
 * @param event 键盘事件（只处理 Tab）
 * @returns 是否接管了该事件
 */
export function trapFocusWithin(
    root: HTMLElement | null | undefined,
    event: KeyboardEvent,
): boolean {
    if (!root || event.key !== 'Tab') {
        return false
    }
    const focusables = focusablesIn(root)
    const first = focusables[0]
    const last = focusables[focusables.length - 1]
    if (!first || !last) {
        event.preventDefault()
        root.focus()
        return true
    }
    const active = document.activeElement
    const inside = active instanceof HTMLElement && root.contains(active)
    if (!event.shiftKey && (!inside || active === last)) {
        event.preventDefault()
        first.focus()
        return true
    }
    if (event.shiftKey && (!inside || active === first)) {
        event.preventDefault()
        last.focus()
        return true
    }
    return false
}
