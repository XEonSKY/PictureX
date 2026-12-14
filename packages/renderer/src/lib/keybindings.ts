import type { KeybindingActionId, KeybindingOverrides } from '@picturex/contracts'
import { defaultKeybindingKeys } from '@picturex/contracts'
import { hasMessage, t } from './i18n'

/** 键位作用域：动作 id 中 `.` 之前的部分。 */
export type KeybindingScope = 'viewer' | 'video' | 'global'

/**
 * 把键盘事件的主键转换成键位表里的存储形式。
 *
 * @param event 键盘事件
 * @returns 规范化后的键名；修饰键返回空串
 */
export function eventKey(event: KeyboardEvent): string {
    if (event.key === ' ') {
        return 'Space'
    }
    return event.key.length === 1 ? event.key.toLowerCase() : event.key
}

/**
 * 判断事件是否命中某个动作当前生效的键（忽略修饰键）。
 *
 * @param event 键盘事件
 * @param actionId 动作 id
 * @param overrides 键位覆盖表
 * @returns 命中时为 true
 */
export function matchesBinding(
    event: KeyboardEvent,
    actionId: KeybindingActionId,
    overrides: Readonly<KeybindingOverrides>,
): boolean {
    const expected = overrides[actionId] ?? defaultKeybindingKeys[actionId]
    return eventKey(event) === expected
}

/**
 * 判断事件是否命中全局快捷键（必须带 Ctrl 或 Cmd）。
 *
 * 全局动作在键位表里只记录主键，修饰键固定为 Ctrl/Cmd，避免与页面内的普通按键抢事件。
 *
 * @param event 键盘事件
 * @param actionId 动作 id
 * @param overrides 键位覆盖表
 * @returns 命中时为 true
 */
export function matchesGlobalShortcut(
    event: KeyboardEvent,
    actionId: KeybindingActionId,
    overrides: Readonly<KeybindingOverrides>,
): boolean {
    if (!event.ctrlKey && !event.metaKey) {
        return false
    }
    const expected = overrides[actionId] ?? defaultKeybindingKeys[actionId]
    return eventKey(event) === expected
}

/**
 * 取动作所属作用域；作用域内允许重复键，跨作用域不参与冲突判定。
 *
 * @param actionId 动作 id
 * @returns 作用域名
 */
export function scopeOf(actionId: string): KeybindingScope {
    const head = actionId.split('.')[0]
    return head === 'viewer' || head === 'video' ? head : 'global'
}

/**
 * 键名的本地化显示；没有专用文案时回落到键名本身。
 *
 * @param key 规范化后的键名
 * @returns 可读的键名文案
 */
export function keybindingLabel(key: string): string {
    const id = `settings.keybindings.key.${key}`
    if (hasMessage(id)) {
        return t(id)
    }
    return key.length === 1 ? key.toUpperCase() : key
}
