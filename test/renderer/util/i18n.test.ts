import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { t } from '../../../src/renderer/util/i18n.ts'
import { loadLocale } from '../../../src/renderer/util/locale-messages.ts'

afterEach(() => {
    vi.restoreAllMocks()
})

describe('i18n 缺键告警', () => {
    // 语言包是异步 import：先等预热完成再断言文案命中。
    beforeAll(async () => {
        await loadLocale('zh-CN')
    })

    it('同一缺失键只告警一次', () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
        const missingKey = '__picturex_missing_key_for_test__'

        for (let index = 0; index < 10; index += 1) {
            // 缺失时回落到键名本身，而不是静默返回空串。
            expect(t(missingKey)).toBe(missingKey)
        }

        const warnings = warn.mock.calls.filter((call) => String(call[0]).includes(missingKey))
        expect(warnings).toHaveLength(1)
    })

    it('已有文案不告警', () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

        // 任意一个真实存在的键都不应触发缺键告警。
        expect(t('nav.albums')).toBe('相册')
        expect(warn).not.toHaveBeenCalled()
    })
})
