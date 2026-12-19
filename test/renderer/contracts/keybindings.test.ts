import { describe, expect, it } from 'vitest'
import {
    KEYBINDINGS_DEFAULT_STEP_PX,
    defaultKeybindingKeys,
    defaultKeybindings,
    keybindingActionIds,
    keybindingsSchema,
    normalizeKeybindingKey,
    resolveKeybindingKey,
    settingsSchema,
} from '../../../src/renderer/contracts/schemas.ts'

/** 一份合法的最小设置，便于只测 keybindings 相关行为。 */
function baseSettings(): Record<string, unknown> {
    return {
        theme: 'system',
        language: 'zh-CN',
        thumbnailQuality: 80,
    }
}

describe('defaultKeybindingKeys', () => {
    it('每个可绑定动作都有默认键，且键名已是存储形式', () => {
        expect(Object.keys(defaultKeybindingKeys).sort()).toEqual([...keybindingActionIds].sort())
        for (const key of Object.values(defaultKeybindingKeys)) {
            expect(normalizeKeybindingKey(key)).toBe(key)
        }
    })

    it('覆盖优先于默认，未覆盖时回落默认', () => {
        expect(resolveKeybindingKey({}, 'viewer.next')).toBe('ArrowRight')
        expect(resolveKeybindingKey({ 'viewer.next': 'j' }, 'viewer.next')).toBe('j')
    })
})

describe('keybindingsSchema', () => {
    it('动作 id 白名单共 21 条且不重复', () => {
        expect(keybindingActionIds).toHaveLength(21)
        expect(new Set(keybindingActionIds).size).toBe(21)
        expect(keybindingActionIds).toContain('viewer.prev')
        expect(keybindingActionIds).toContain('global.back')
        // WSAD 热区不参与换键，不出现在白名单
        expect(keybindingActionIds).not.toContain('hotzone.up')
    })

    it('整体缺失时按默认值补齐', () => {
        const parsed = keybindingsSchema.parse(undefined)
        expect(parsed).toEqual(defaultKeybindings)
        expect(parsed.version).toBe(1)
        expect(parsed.overrides).toEqual({})
        expect(parsed.wsadHotzone).toEqual({ enabled: true, stepPx: KEYBINDINGS_DEFAULT_STEP_PX })
    })

    it('未知动作 id 被丢弃、其余覆盖保留', () => {
        const parsed = keybindingsSchema.parse({
            version: 1,
            overrides: {
                'viewer.prev': 'ArrowUp',
                'viewer.next': 'ArrowDown',
                'viewer.doesNotExist': 'ArrowLeft',
                'hotzone.up': 'w',
            },
            wsadHotzone: { enabled: false, stepPx: 40 },
        })
        expect(parsed.overrides).toEqual({ 'viewer.prev': 'ArrowUp', 'viewer.next': 'ArrowDown' })
        expect(parsed.wsadHotzone.stepPx).toBe(40)
        expect(parsed.wsadHotzone.enabled).toBe(false)
    })

    it('非法值类型的覆盖项被丢弃而不整份报错', () => {
        const parsed = keybindingsSchema.parse({
            overrides: { 'viewer.prev': 'ArrowUp', 'viewer.next': 42, 'viewer.rotate': '' },
        })
        expect(parsed.overrides).toEqual({ 'viewer.prev': 'ArrowUp' })
    })

    it('单字母键名归一化为小写，空格保留为 Space', () => {
        const parsed = keybindingsSchema.parse({
            overrides: { 'viewer.rotate': 'R', 'video.togglePlay': 'Space' },
        })
        expect(parsed.overrides).toEqual({ 'viewer.rotate': 'r', 'video.togglePlay': 'Space' })
        expect(normalizeKeybindingKey('W')).toBe('w')
        expect(normalizeKeybindingKey('Space')).toBe('Space')
        expect(normalizeKeybindingKey('')).toBeNull()
    })

    it('stepPx 越界回落默认 24', () => {
        for (const stepPx of [0, -5, 201, 1000, 2.5, Number.NaN]) {
            const parsed = keybindingsSchema.parse({ wsadHotzone: { enabled: true, stepPx } })
            expect(parsed.wsadHotzone.stepPx).toBe(KEYBINDINGS_DEFAULT_STEP_PX)
        }
        for (const stepPx of [1, 24, 200]) {
            const parsed = keybindingsSchema.parse({ wsadHotzone: { enabled: true, stepPx } })
            expect(parsed.wsadHotzone.stepPx).toBe(stepPx)
        }
    })

    it('stepPx 类型错误回落默认，enabled 类型错误回落 true', () => {
        const parsed = keybindingsSchema.parse({ wsadHotzone: { enabled: 'yes', stepPx: '24' } })
        expect(parsed.wsadHotzone).toEqual({ enabled: true, stepPx: KEYBINDINGS_DEFAULT_STEP_PX })
    })

    it('heatzone 字段整体缺失时按默认值补齐', () => {
        const parsed = keybindingsSchema.parse({ overrides: { 'viewer.prev': 'ArrowUp' } })
        expect(parsed.wsadHotzone).toEqual({ enabled: true, stepPx: KEYBINDINGS_DEFAULT_STEP_PX })
        expect(parsed.overrides).toEqual({ 'viewer.prev': 'ArrowUp' })
    })
})

describe('settingsSchema.keybindings', () => {
    it('缺失 keybindings 时补默认值', () => {
        const parsed = settingsSchema.parse(baseSettings())
        expect(parsed.keybindings).toEqual(defaultKeybindings)
    })

    it('settingsSchema 中未知动作 id 被丢弃', () => {
        const parsed = settingsSchema.parse({
            ...baseSettings(),
            keybindings: {
                version: 1,
                overrides: { 'viewer.prev': 'ArrowUp', 'viewer.nonexistent': 'x' },
                wsadHotzone: { enabled: true, stepPx: 300 },
            },
        })
        expect(parsed.keybindings.overrides).toEqual({ 'viewer.prev': 'ArrowUp' })
        expect(parsed.keybindings.wsadHotzone.stepPx).toBe(KEYBINDINGS_DEFAULT_STEP_PX)
    })

    it('keybindings 类型错误时整块按默认值补齐，不拖垮其它字段', () => {
        const parsed = settingsSchema.parse({ ...baseSettings(), keybindings: 'garbage' })
        expect(parsed.keybindings).toEqual(defaultKeybindings)
        expect(parsed.theme).toBe('system')
    })

    it('默认值常量不会被解析结果污染', () => {
        const parsed = keybindingsSchema.parse({
            overrides: { 'viewer.prev': 'ArrowUp' },
            wsadHotzone: { enabled: false, stepPx: 12 },
        })
        parsed.overrides['viewer.next'] = 'ArrowDown'
        expect(defaultKeybindings.overrides).toEqual({})
        expect(defaultKeybindings.wsadHotzone).toEqual({
            enabled: true,
            stepPx: KEYBINDINGS_DEFAULT_STEP_PX,
        })
    })
})
