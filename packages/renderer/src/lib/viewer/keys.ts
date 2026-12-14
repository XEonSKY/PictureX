import type { KeybindingActionId, KeybindingOverrides } from '@picturex/contracts'
import { matchesBinding } from '../keybindings'

/** 查看器可绑定的动作与处理函数。 */
export interface ViewerKeyHandlers {
    /** 关闭查看器 */
    close?: () => void
    /** 上一张 */
    prev?: () => void
    /** 下一张 */
    next?: () => void
    /** 放大 */
    zoomIn?: () => void
    /** 缩小 */
    zoomOut?: () => void
    /** 回到适应窗口 */
    zoomReset?: () => void
    /** 1:1 像素 */
    actualSize?: () => void
    /** 填充窗口 */
    fill?: () => void
    /** 旋转 */
    rotate?: () => void
}

/**
 * 判断按键是否命中某个查看器动作的当前键位。
 *
 * @param event 键盘事件
 * @param action 动作 id
 * @param overrides 用户的键位覆盖表
 * @returns 命中时为 true
 */
export function viewerActionMatches(
    event: KeyboardEvent,
    action: KeybindingActionId,
    overrides: Readonly<KeybindingOverrides>,
): boolean {
    return matchesBinding(event, action, overrides)
}

/** 分发顺序：关闭优先，其次翻页，最后缩放与旋转。 */
const actionOrder: readonly (readonly [keyof ViewerKeyHandlers, KeybindingActionId])[] = [
    ['close', 'viewer.close'],
    ['prev', 'viewer.prev'],
    ['next', 'viewer.next'],
    ['zoomIn', 'viewer.zoomIn'],
    ['zoomOut', 'viewer.zoomOut'],
    ['zoomReset', 'viewer.zoomReset'],
    ['actualSize', 'viewer.actualSize'],
    ['fill', 'viewer.fill'],
    ['rotate', 'viewer.rotate'],
]

/**
 * 按用户键位分发查看器动作。
 *
 * 带 Ctrl / Cmd / Alt 的组合键不处理，留给应用级快捷键；
 * 命中后返回 true，调用方据此 preventDefault。
 *
 * @param handlers 动作处理函数
 * @param overrides 读取用户键位覆盖表的函数
 * @returns 键盘处理函数；命中动作时返回 true
 */
export function useViewerKeys(
    handlers: ViewerKeyHandlers,
    overrides: () => Readonly<KeybindingOverrides>,
): (event: KeyboardEvent) => boolean {
    return (event: KeyboardEvent): boolean => {
        if (event.metaKey || event.ctrlKey || event.altKey) {
            return false
        }
        const table = overrides()
        for (const [name, action] of actionOrder) {
            const handler = handlers[name]
            if (handler && viewerActionMatches(event, action, table)) {
                handler()
                return true
            }
        }
        return false
    }
}
