import { describe, expect, it } from 'vitest'
import { resolveListColumns } from '../../../src/lib/asset-grid/list-columns.ts'

/**
 * 统计模板里的轨道数量。
 *
 * @param template CSS grid 模板
 * @returns 轨道数
 */
function trackCount(template: string): number {
    let depth = 0
    let count = 1
    for (const char of template) {
        if (char === '(') {
            depth += 1
        } else if (char === ')') {
            depth -= 1
        } else if (char === ' ' && depth === 0) {
            count += 1
        }
    }
    return count
}

describe('resolveListColumns', () => {
    it('超宽窗口显示全部列', () => {
        const layout = resolveListColumns(1400)
        expect(layout.showSize).toBe(true)
        expect(layout.showType).toBe(true)
        expect(layout.showTaken).toBe(true)
        expect(layout.showAdded).toBe(true)
        expect(layout.showFavorite).toBe(true)
        expect(layout.showActions).toBe(true)
        expect(trackCount(layout.template)).toBe(10)
    })

    it('宽度不够时先放弃导入时间列', () => {
        const layout = resolveListColumns(900)
        expect(layout.showAdded).toBe(false)
        expect(layout.showTaken).toBe(true)
        expect(trackCount(layout.template)).toBe(9)
    })

    it('继续变窄时放弃拍摄时间与类型列', () => {
        const narrow = resolveListColumns(700)
        expect(narrow.showTaken).toBe(false)
        expect(narrow.showAdded).toBe(false)
        expect(narrow.showSize).toBe(true)
        expect(trackCount(narrow.template)).toBe(8)

        const narrower = resolveListColumns(600)
        expect(narrower.showType).toBe(false)
        expect(narrower.showSize).toBe(false)
        expect(trackCount(narrower.template)).toBe(6)
    })

    it('窄窗口只保留名称与操作列', () => {
        const layout = resolveListColumns(400)
        expect(layout.showFavorite).toBe(false)
        expect(layout.showActions).toBe(true)
        expect(trackCount(layout.template)).toBe(4)
        expect(layout.template).toContain('minmax(160px, 1fr)')
    })

    it('回收站窄屏最后才放弃操作列', () => {
        const layout = resolveListColumns(400, 12, { trash: true })
        expect(layout.showFavorite).toBe(false)
        expect(layout.showActions).toBe(true)
        expect(layout.template).toContain('72px')
    })

    it('回收站极窄时操作列也保持最小可用列', () => {
        const layout = resolveListColumns(300, 12, { trash: true })
        expect(layout.showActions).toBe(false)
        expect(trackCount(layout.template)).toBe(3)
    })

    it('极窄窗口只剩选择、缩略图与名称列', () => {
        const layout = resolveListColumns(300)
        expect(layout.showActions).toBe(false)
        expect(trackCount(layout.template)).toBe(3)
    })

    it('模板宽度总和不超过可用宽度', () => {
        for (const width of [300, 480, 640, 820, 1000, 1200, 1600]) {
            const layout = resolveListColumns(width)
            const fixed = layout.template
                .split(' ')
                .filter((part) => part.endsWith('px'))
                .reduce((sum, part) => sum + Number.parseFloat(part), 0)
            const tracks = trackCount(layout.template)
            // 名称列的 1fr 至少占最小宽度，加上列间距后仍应放得下。
            expect(fixed + 160 + layout.gap * (tracks - 1)).toBeLessThanOrEqual(width)
        }
    })
})
