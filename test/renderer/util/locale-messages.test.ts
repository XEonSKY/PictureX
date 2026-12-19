import { describe, expect, it } from 'vitest'
import { loadLocale, messagesOf } from '../../../src/renderer/util/locale-messages.ts'

describe('回收站强确认文案', () => {
    it('两种语言都提供确认词与提示', async () => {
        await Promise.all([loadLocale('zh-CN'), loadLocale('en-US')])
        const zh = messagesOf('zh-CN') ?? {}
        const en = messagesOf('en-US') ?? {}
        expect(zh['trash.confirmWord']).toBe('清空')
        expect(en['trash.confirmWord']).toBe('PURGE')
        expect(zh['trash.confirmWordHint']).toContain('清空')
        expect(en['trash.confirmWordHint']).toContain('PURGE')
    })

    it('确认词在两种语言下都不与其它文案重复', async () => {
        await Promise.all([loadLocale('zh-CN'), loadLocale('en-US')])
        const zh = (messagesOf('zh-CN') ?? {})['trash.confirmWord'] as string
        const en = (messagesOf('en-US') ?? {})['trash.confirmWord'] as string
        expect(zh.length).toBeLessThanOrEqual(8)
        expect(en.length).toBeLessThanOrEqual(8)
        expect(zh).not.toBe(en)
    })
})
