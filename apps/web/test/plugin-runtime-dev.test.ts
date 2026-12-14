import { describe, expect, it } from 'vitest'
import {
    rewriteRuntimeEntryUrl,
    RUNTIME_ENTRY_URL,
    RUNTIME_SOURCE_URL,
} from '../vite-plugins/plugin-runtime-dev'

describe('开发模式的插件运行时入口', () => {
    it('把 import map 的固定目标转发到源码入口', () => {
        expect(rewriteRuntimeEntryUrl(RUNTIME_ENTRY_URL)).toBe(RUNTIME_SOURCE_URL)
        // 保留 Vite 的版本查询串，否则 HMR 会一直拿旧模块。
        expect(rewriteRuntimeEntryUrl(`${RUNTIME_ENTRY_URL}?t=123`)).toBe(
            `${RUNTIME_SOURCE_URL}?t=123`,
        )
    })

    it('其它地址原样放行', () => {
        expect(rewriteRuntimeEntryUrl('/src/main.ts')).toBe('/src/main.ts')
        expect(rewriteRuntimeEntryUrl('/assets/index-abc.js')).toBe('/assets/index-abc.js')
        expect(rewriteRuntimeEntryUrl('')).toBe('')
    })
})
