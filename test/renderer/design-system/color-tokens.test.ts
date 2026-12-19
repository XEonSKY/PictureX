// @vitest-environment node
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
    pxAccentPresets,
    pxColorTokens,
    pxShadowTokens,
} from '../../../src/renderer/design-system/color-tokens.ts'
import { createPxTheme } from '../../../src/renderer/design-system/theme.ts'
import { pxZIndex } from '../../../src/renderer/design-system/z-index.ts'

const css = readFileSync(
    new URL('../../../src/renderer/design-system/tokens.css', import.meta.url),
    'utf8',
)

/**
 * 取某个作用域块里的一条自定义属性值。
 *
 * @param block 作用域选择器
 * @param name 变量名（不含 `--`）
 * @returns 颜色文本；找不到时为空串
 */
function tokenIn(block: string, name: string): string {
    const start = css.indexOf(block)
    if (start < 0) {
        return ''
    }
    const end = css.indexOf('}', start)
    const body = css.slice(start, end)
    return new RegExp(`--${name}:\\s*([^;]+);`).exec(body)?.[1]?.trim() ?? ''
}

describe('设计色双源一致性', () => {
    it('浅色主题的品牌色与语义色与 tokens.css 相同', () => {
        expect(tokenIn(':root {', 'px-color-brand')).toBe(pxColorTokens.light.brand)
        expect(tokenIn(':root {', 'px-color-success')).toBe(pxColorTokens.light.success)
        expect(tokenIn(':root {', 'px-color-warning')).toBe(pxColorTokens.light.warning)
        expect(tokenIn(':root {', 'px-color-danger')).toBe(pxColorTokens.light.danger)
    })

    it('深色主题的品牌色与语义色与 tokens.css 相同', () => {
        const dark = ":root[data-theme='dark']"
        expect(tokenIn(dark, 'px-color-brand')).toBe(pxColorTokens.dark.brand)
        expect(tokenIn(dark, 'px-color-success')).toBe(pxColorTokens.dark.success)
        expect(tokenIn(dark, 'px-color-warning')).toBe(pxColorTokens.dark.warning)
        expect(tokenIn(dark, 'px-color-danger')).toBe(pxColorTokens.dark.danger)
    })

    it('默认强调色就是第一个预设，浮层阴影与 tokens.css 同值', () => {
        expect(pxAccentPresets[0]?.value).toBe(pxColorTokens.light.brand)
        expect(tokenIn(':root {', 'px-shadow-3')).toBe(pxShadowTokens.elevated)
        // 次级浮层同样必须逐字一致：两份手写的阴影最容易在这里漂移。
        expect(tokenIn(':root {', 'px-shadow-2')).toBe(pxShadowTokens.secondary)
    })

    it('层级常量与 tokens.css 的 --px-z-* 逐项一致', () => {
        const mapping = {
            base: 'z-base',
            sticky: 'z-sticky',
            stickyRaised: 'z-sticky-raised',
            overlay: 'z-overlay',
            modal: 'z-modal',
            dropdown: 'z-dropdown',
            toast: 'z-toast',
            debug: 'z-debug',
        } as const
        for (const [key, token] of Object.entries(mapping)) {
            const cssValue = tokenIn(':root {', `px-${token}`)
            expect(Number(cssValue)).toBe(pxZIndex[key as keyof typeof pxZIndex])
        }
    })

    it('主题浮层层级取自层级常量', () => {
        const components = createPxTheme('light').components ?? {}
        const popups = ['Select', 'Dropdown', 'Tooltip', 'Popover'] as const
        for (const name of popups) {
            const config = components[name] as { zIndexPopup?: number } | undefined
            expect(config?.zIndexPopup).toBe(pxZIndex.dropdown)
        }
    })
})
