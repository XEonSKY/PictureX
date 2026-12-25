import { describe, expect, it } from 'vitest'
import { formatBytes, formatDateTime } from '../../../src/renderer/util/format'
import { setLocale } from '../../../src/renderer/util/i18n'

describe('formatBytes', () => {
    it('按 1024 进制切换单位', () => {
        expect(formatBytes(0)).toBe('0 B')
        expect(formatBytes(1023)).toBe('1023 B')
        expect(formatBytes(1536)).toBe('1.5 KB')
        expect(formatBytes(5 * 1024 * 1024)).toBe('5.0 MB')
        expect(formatBytes(3 * 1024 ** 3)).toBe('3.00 GB')
    })

    it('负数按 0 处理', () => {
        expect(formatBytes(-10)).toBe('0 B')
    })
})

describe('formatDateTime', () => {
    it('缺失或非法时间返回短横线', () => {
        expect(formatDateTime(null)).toBe('—')
        expect(formatDateTime(Number.NaN)).toBe('—')
    })

    it('跟随应用语言而不是系统语言', () => {
        const value = Date.UTC(2026, 10, 30, 12, 0)
        setLocale('en-US')
        const english = formatDateTime(value, { dateStyle: 'short', timeStyle: 'short' })
        setLocale('zh-CN')
        const chinese = formatDateTime(value, { dateStyle: 'short', timeStyle: 'short' })
        expect(english).not.toBe(chinese)
        // 英文短日期是 M/D/YY，中文是 Y/M/D；只断言两者确实来自不同语言环境。
        expect(english).toContain('/')
        expect(chinese).toContain('/')
    })
})
