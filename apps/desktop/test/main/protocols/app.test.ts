import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { importMapSource, withInlineScriptHash } from '../../../src/main/protocols/app'

const indexHtml = resolve(import.meta.dirname, '../../../../web/index.html')

describe('importMapSource', () => {
    it('提取 index.html 中的静态 import map', () => {
        const html = readFileSync(indexHtml, 'utf8')
        const source = importMapSource(html)
        expect(source).not.toBeNull()
        const parsed = JSON.parse(source ?? '{}') as { imports: Record<string, string> }
        // 外部插件依赖的裸模块名必须全部指向插件运行时入口（固定文件名，不走哈希）。
        for (const name of ['@picturex/plugin-sdk', '@xeonsky/app-ui', '@picturex/ui', 'vue']) {
            expect(parsed.imports[name]).toBe('/assets/plugin-sdk-entry.js')
        }
    })

    it('import map 位于 head 中，且早于任何 module 脚本', () => {
        const html = readFileSync(indexHtml, 'utf8')
        const mapIndex = html.indexOf('<script type="importmap">')
        const moduleIndex = html.indexOf('<script type="module"')
        expect(mapIndex).toBeGreaterThan(-1)
        expect(moduleIndex).toBeGreaterThan(mapIndex)
        expect(html.indexOf('</head>')).toBeGreaterThan(mapIndex)
    })

    it('CSP 按 import map 正文的 SHA-256 放行，且脚本指令不含 unsafe-inline', () => {
        const source = importMapSource(readFileSync(indexHtml, 'utf8')) ?? ''
        const csp = withInlineScriptHash(source)
        const expected = createHash('sha256').update(source, 'utf8').digest('base64')
        expect(csp).toContain(`script-src 'self' 'sha256-${expected}';`)
        expect(csp).not.toContain("script-src 'self' 'unsafe-inline'")
        // 其余基础指令必须原样保留，否则会让整个 CSP 变松。
        expect(csp).toContain("object-src 'none'")
        expect(csp).toContain("frame-ancestors 'none'")
        expect(csp).toContain("default-src 'self'")
    })

    it('没有 import map 时返回 null', () => {
        expect(importMapSource('<html><head></head><body></body></html>')).toBeNull()
    })

    it('哈希按正文原样计算，不含 script 标签', () => {
        const source = importMapSource(readFileSync(indexHtml, 'utf8')) ?? ''
        const hash = createHash('sha256').update(source, 'utf8').digest('base64')
        expect(hash.length).toBeGreaterThan(20)
        expect(source.includes('<script')).toBe(false)
    })
})
