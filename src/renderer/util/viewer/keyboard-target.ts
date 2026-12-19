/**
 * 判断按键是否发生在可编辑控件里。
 *
 * 输入框、文本域、下拉与 contentEditable 区域里的按键属于文本编辑，
 * 查看器与 WSAD 热区都应让行。
 *
 * @param event 键盘事件
 * @returns 可编辑控件内时为 true
 */
export function isEditingTarget(event: KeyboardEvent): boolean {
    const target = event.target
    if (!(target instanceof HTMLElement)) {
        return false
    }
    return target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)
}
