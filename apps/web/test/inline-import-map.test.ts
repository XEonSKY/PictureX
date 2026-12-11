import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { INLINE_IMPORT_MAP } from '../src/lib/web-inline-script'
import { securityHeaders } from '../src/lib/web-security'

const indexHtml = resolve(import.meta.dirname, '../index.html')

describe('生产 CSP 放行内联 import map', () => {
    it('常量与 index.html 中的 import map 逐字节一致', () => {
        const html = readFileSync(indexHtml, 'utf8')
        const match = /<script type="importmap">([\s\S]*?)<\/script>/.exec(html)
        expect(match?.[1]).toBe(INLINE_IMPORT_MAP)
        // 内容必须是合法 JSON，否则浏览器会丢弃整条 import map。
        expect(() => JSON.parse(INLINE_IMPORT_MAP) as unknown).not.toThrow()
    })

    it('生产 CSP 只按哈希放行，不使用 unsafe-inline', () => {
        const headers = securityHeaders(false)
        const csp = headers['content-security-policy'] ?? ''
        const hash = createHash('sha256').update(INLINE_IMPORT_MAP, 'utf8').digest('base64')
        expect(csp).toContain(`'sha256-${hash}'`)
        // 只有样式允许 unsafe-inline，脚本指令里不得出现。
        const scriptSrc = /script-src [^;]+/.exec(csp)?.[0] ?? ''
        expect(scriptSrc).not.toContain('unsafe-inline')
        expect(scriptSrc).toContain("script-src 'self'")
    })

    it('开发模式仍放宽内联脚本以支持 HMR', () => {
        expect(securityHeaders(true)['content-security-policy']).toContain(
            "script-src 'self' 'unsafe-inline'",
        )
    })
})
