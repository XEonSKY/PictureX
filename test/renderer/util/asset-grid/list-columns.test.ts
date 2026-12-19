import { describe, expect, it } from 'vitest'
import {
    albumListColumns,
    resolveCustomListColumns,
    resolveListColumns,
} from '../../../../src/renderer/util/asset-grid/list-columns.ts'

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
    it('超宽窗口显示相册全部列，且没有行尾操作列', () => {
        const layout = resolveListColumns(1400)
        const keys = layout.columns.map((column) => column.key)
        expect(keys).toEqual([
            'select',
            'thumb',
            'name',
            'size',
            'type',
            'dimensions',
            'taken',
            'added',
            'favorite',
        ])
        expect(keys).not.toContain('actions')
        expect(layout.template).not.toContain('72px')
        expect(trackCount(layout.template)).toBe(9)
    })

    it('宽度不够时先放弃导入时间列', () => {
        const layout = resolveListColumns(900)
        expect(layout.columns.some((column) => column.key === 'added')).toBe(false)
        expect(layout.columns.some((column) => column.key === 'taken')).toBe(true)
        expect(trackCount(layout.template)).toBe(8)
    })

    it('继续变窄时放弃时间、类型与大小列', () => {
        const narrow = resolveListColumns(700)
        expect(narrow.columns.some((column) => column.key === 'taken')).toBe(false)
        expect(narrow.columns.some((column) => column.key === 'added')).toBe(false)
        expect(narrow.columns.some((column) => column.key === 'size')).toBe(true)
        expect(trackCount(narrow.template)).toBe(7)

        const narrower = resolveListColumns(600)
        expect(narrower.columns.some((column) => column.key === 'type')).toBe(false)
        expect(narrower.columns.some((column) => column.key === 'size')).toBe(true)
        expect(trackCount(narrower.template)).toBe(6)
    })

    it('400px 下只保留选择、缩略图、名称与尺寸列', () => {
        const layout = resolveListColumns(400)
        expect(layout.columns.map((column) => column.key)).toEqual([
            'select',
            'thumb',
            'name',
            'dimensions',
        ])
        expect(trackCount(layout.template)).toBe(4)
        expect(layout.template).toContain('minmax(160px, 1fr)')
    })

    it('回收站隐藏收藏列，操作仍走右键菜单', () => {
        const layout = resolveListColumns(400, 12, { trash: true })
        expect(layout.columns.some((column) => column.key === 'favorite')).toBe(false)
        expect(layout.columns.some((column) => column.key === 'actions')).toBe(false)
    })

    it('极窄窗口只剩选择、缩略图与名称列', () => {
        const layout = resolveListColumns(300)
        expect(layout.columns.map((column) => column.key)).toEqual(['select', 'thumb', 'name'])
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

describe('resolveCustomListColumns', () => {
    it('关闭选择时移除选择列，表头与行仍共用同一份模板', () => {
        const layout = resolveCustomListColumns(800, 12, albumListColumns, { selection: false })
        expect(layout.columns.some((column) => column.role === 'select')).toBe(false)
        expect(trackCount(layout.template)).toBe(layout.columns.length)
    })

    it('自定义列按 dropOrder 依次放弃，名称列永不消失', () => {
        const layout = resolveCustomListColumns(360, 12, [
            { key: 'select', labelKey: '', role: 'select', width: 36 },
            { key: 'thumb', labelKey: '', role: 'thumb', width: 40 },
            { key: 'title', labelKey: 'pixiv.sort.title', role: 'name', minWidth: 160 },
            {
                key: 'author',
                labelKey: 'pixiv.filter.authors',
                role: 'text',
                width: 120,
                dropOrder: 2,
            },
            {
                key: 'pages',
                labelKey: 'pixiv.detail.pageCount',
                role: 'text',
                width: 72,
                align: 'end',
                dropOrder: 3,
            },
            {
                key: 'bookmark',
                labelKey: 'list.header.favorite',
                role: 'icon',
                width: 40,
                align: 'center',
                dropOrder: 4,
            },
        ])
        expect(layout.columns.map((column) => column.key)).toEqual([
            'select',
            'thumb',
            'title',
            'bookmark',
        ])
        expect(layout.template).toContain('minmax(160px, 1fr)')
    })
})
