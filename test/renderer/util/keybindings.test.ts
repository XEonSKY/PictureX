import { describe, expect, it } from 'vitest'
import { defaultKeybindingKeys } from '../../../src/renderer/contracts'
import {
    eventKey,
    keybindingLabel,
    matchesBinding,
    matchesGlobalShortcut,
    scopeOf,
} from '../../../src/renderer/util/keybindings.ts'

/**
 * 构造一个只带键位判断所需字段的键盘事件。
 *
 * @param key 键名
 * @param modifiers 修饰键
 * @returns 事件对象
 */
function keyEvent(
    key: string,
    modifiers: { ctrlKey?: boolean; metaKey?: boolean } = {},
): KeyboardEvent {
    return { key, ctrlKey: false, metaKey: false, ...modifiers } as KeyboardEvent
}

describe('eventKey', () => {
    it('空格归一化为 Space，单字母转小写', () => {
        expect(eventKey(keyEvent(' '))).toBe('Space')
        expect(eventKey(keyEvent('R'))).toBe('r')
        expect(eventKey(keyEvent('ArrowLeft'))).toBe('ArrowLeft')
    })
})

describe('matchesBinding', () => {
    it('未覆盖时用契约里的默认键', () => {
        expect(matchesBinding(keyEvent('ArrowRight'), 'viewer.next', {})).toBe(true)
        expect(matchesBinding(keyEvent('l'), 'viewer.next', {})).toBe(false)
    })

    it('被覆盖后默认键不再生效', () => {
        const overrides = { 'viewer.next': 'l' }
        expect(matchesBinding(keyEvent('l'), 'viewer.next', overrides)).toBe(true)
        expect(matchesBinding(keyEvent('ArrowRight'), 'viewer.next', overrides)).toBe(false)
    })

    it('视频动作默认键与查看器可同名而不冲突', () => {
        expect(defaultKeybindingKeys['viewer.prev']).toBe('ArrowLeft')
        expect(defaultKeybindingKeys['video.seekBack']).toBe('ArrowLeft')
    })
})

describe('matchesGlobalShortcut', () => {
    it('必须带 Ctrl 或 Cmd', () => {
        expect(matchesGlobalShortcut(keyEvent('f'), 'global.focusSearch', {})).toBe(false)
        expect(
            matchesGlobalShortcut(keyEvent('f', { ctrlKey: true }), 'global.focusSearch', {}),
        ).toBe(true)
        expect(
            matchesGlobalShortcut(keyEvent('f', { metaKey: true }), 'global.focusSearch', {}),
        ).toBe(true)
    })
})

describe('scopeOf', () => {
    it('按动作 id 前缀划分作用域', () => {
        expect(scopeOf('viewer.edit')).toBe('viewer')
        expect(scopeOf('video.mute')).toBe('video')
        expect(scopeOf('global.back')).toBe('global')
    })
})

describe('keybindingLabel', () => {
    it('有专用文案时用文案，没有时回落到键名', () => {
        expect(keybindingLabel('Space')).toBe('空格')
        expect(keybindingLabel('j')).toBe('J')
        expect(keybindingLabel('F13')).toBe('F13')
    })
})
