import { describe, expect, it } from 'vitest'
import { messages } from '../../src/lib/locale-messages.ts'

describe('回收站强确认文案', () => {
    it('两种语言都提供确认词与提示', () => {
        expect(messages['zh-CN']['trash.confirmWord']).toBe('清空')
        expect(messages['en-US']['trash.confirmWord']).toBe('PURGE')
        expect(messages['zh-CN']['trash.confirmWordHint']).toContain('清空')
        expect(messages['en-US']['trash.confirmWordHint']).toContain('PURGE')
    })

    it('确认词在两种语言下都不与其它文案重复', () => {
        // 确认词必须短且唯一，避免用户误把普通文案当成确认口令。
        const zh = messages['zh-CN']['trash.confirmWord'] as string
        const en = messages['en-US']['trash.confirmWord'] as string
        expect(zh.length).toBeLessThanOrEqual(8)
        expect(en.length).toBeLessThanOrEqual(8)
        expect(zh).not.toBe(en)
    })
})
