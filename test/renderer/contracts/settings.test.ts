import { describe, expect, it } from 'vitest'
import { parseSettings, settingsSchema } from '../../../src/renderer/contracts/schemas.ts'

describe('parseSettings', () => {
    it('整个对象合法时不做字段迁移', () => {
        const result = parseSettings(settingsSchema.parse({}))
        expect(result.issues).toEqual([])
    })

    it('旧枚举值只迁移该字段，其它字段保留', () => {
        const result = parseSettings({
            theme: 'dark',
            accentColor: '#112233',
            inferenceEngine: 'openvino',
            hfMirrorMode: 'auto',
        })
        expect(result.settings.inferenceEngine).toBe('auto')
        expect(result.settings.hfMirrorMode).toBe('mirror')
        expect(result.settings.theme).toBe('dark')
        expect(result.settings.accentColor).toBe('#112233')
        expect(result.issues.map((issue) => issue.path)).toEqual([
            'inferenceEngine',
            'hfMirrorMode',
        ])
    })

    it('缺失必填字段按默认值补齐', () => {
        const result = parseSettings({ accentColor: '#445566' })
        expect(result.settings.theme).toBe('system')
        expect(result.settings.language).toBe('zh-CN')
        expect(result.settings.thumbnailQuality).toBe(80)
        expect(result.settings.accentColor).toBe('#445566')
        expect(result.issues).toEqual([])
    })

    it('单个字段类型错误只回落该字段', () => {
        const result = parseSettings({
            language: 'en-US',
            thumbnailQuality: 'high',
            similarThreshold: 40,
        })
        expect(result.settings.language).toBe('en-US')
        expect(result.settings.thumbnailQuality).toBe(80)
        expect(result.settings.similarThreshold).toBe(90)
        expect(result.issues.map((issue) => issue.path).sort()).toEqual([
            'similarThreshold',
            'thumbnailQuality',
        ])
    })

    it('整体不是对象时全部回落默认值并报告', () => {
        const result = parseSettings('garbage')
        expect(result.settings).toEqual(settingsSchema.parse({}))
        expect(result.issues).toHaveLength(1)
        expect(result.issues[0]?.path).toBe('')
    })

    it('默认值解析结果不会被后续解析污染', () => {
        const first = parseSettings({})
        first.settings.keybindings.overrides['viewer.next'] = 'KeyJ'
        const second = parseSettings({})
        expect(second.settings.keybindings.overrides).toEqual({})
    })
})
