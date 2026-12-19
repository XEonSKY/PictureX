import { computed, nextTick } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'

afterEach(() => {
    vi.resetModules()
})

describe('异步内置语言包响应性', () => {
    it('语言包加载完成后，提前缓存的 computed 文案会自动重新求值', async () => {
        vi.resetModules()
        // 首帧查询早于语言包到达会按设计告警一次缺键；这里只验证之后的响应式刷新。
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
        const i18n = await import('../../../src/renderer/util/i18n.ts')
        const label = computed(() => i18n.t('dashboard.shortcut.albums'))
        const before = label.value
        await i18n.loadLocale('zh-CN')
        await nextTick()
        // 加载完成前可能先拿到键名（首帧回退）；加载完成后同一个 computed 必须自刷新。
        expect(['dashboard.shortcut.albums', '我的相册']).toContain(before)
        expect(label.value).toBe('我的相册')
        warn.mockRestore()
    })
})
