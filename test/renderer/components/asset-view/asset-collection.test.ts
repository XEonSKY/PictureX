// @vitest-environment happy-dom
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { describe, expect, it } from 'vitest'
import type { AssetSummary } from '../../../../src/renderer/contracts'
import AssetCollection from '../../../../src/renderer/components/asset-view/AssetCollection.vue'
import type { AssetListColumn } from '../../../../src/renderer/util/asset-grid/list-columns'

/**
 * 造一张最小资产。
 *
 * @param index 序号
 * @returns 资产摘要
 */
function asset(index: number): AssetSummary {
    return {
        id: 'asset-' + String(index),
        albumId: 'aaaaaaaaaaaa',
        seq: index + 1,
        filename: 'photo-' + String(index) + '.jpg',
        kind: 'image',
        width: 1200,
        height: 800,
        size: 1024,
        takenAt: null,
        addedAt: 1767225600000,
        favorite: false,
        thumbUrl: null,
        thumbUrls: null,
        previewUrl: null,
        originalUrl: null,
    }
}

/** 挂载统一资产集合，滚动手势指令用空实现。 */
function mountCollection(
    layout: 'masonry' | 'grid' | 'list',
    count = 4,
    extra: Record<string, unknown> = {},
) {
    return mount(AssetCollection, {
        props: {
            items: Array.from({ length: count }, (_, index) => asset(index)),
            layout,
            ...extra,
        },
        global: { directives: { pxScrollbar: {} } },
    })
}

/** 从内联样式里取出 grid-template-columns 的值。 */
function gridTemplate(style: string): string {
    const match = /grid-template-columns:\s*([^;]+)/.exec(style)
    return match?.[1]?.trim() ?? ''
}

/** 等一帧：视口宽度在挂载后的下一帧写入，列模板随之收敛。 */
async function nextFrame(): Promise<void> {
    await nextTick()
    await new Promise<void>((resolve) => {
        requestAnimationFrame(() => {
            resolve()
        })
    })
    await nextTick()
}

/** 统计 CSS grid 模板里的轨道数量。 */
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

describe('AssetCollection', () => {
    it('列表布局渲染表头与统一瓦片', () => {
        const wrapper = mountCollection('list')
        expect(wrapper.find('.asset-collection--list').exists()).toBe(true)
        expect(wrapper.find('.asset-collection__head').exists()).toBe(true)
        expect(wrapper.findAll('.asset-tile').length).toBeGreaterThan(0)
        wrapper.unmount()
    })

    it('列表表头没有全选框，行内没有操作按钮', () => {
        const wrapper = mountCollection('list')
        expect(wrapper.find('.asset-collection__head [role="checkbox"]').exists()).toBe(false)
        expect(wrapper.find('.asset-tile__cell--actions').exists()).toBe(false)
        expect(wrapper.find('.asset-tile__actions').exists()).toBe(false)
        wrapper.unmount()
    })

    it('表头与行使用同一份列模板和宽度', async () => {
        const descriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth')
        const originalObserver = globalThis.ResizeObserver
        // happy-dom 在 HTMLElement 上定义 clientWidth，只覆盖 Element 会被遮住。
        Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
            configurable: true,
            get: () => 1400,
        })
        globalThis.ResizeObserver = class {
            observe(): void {}
            unobserve(): void {}
            disconnect(): void {}
        } as unknown as typeof ResizeObserver
        try {
            const wrapper = mountCollection('list')
            await nextFrame()
            const head = wrapper.get('.asset-collection__head-row')
            const row = wrapper.get('.asset-tile--list')
            const headTemplate = gridTemplate(head.attributes('style') ?? '')
            const rowTemplate = gridTemplate(row.attributes('style') ?? '')
            expect(headTemplate).toBe(rowTemplate)
            expect(trackCount(headTemplate)).toBe(9)
            expect(headTemplate).toContain('minmax(160px, 1fr)')
            expect(head.attributes('style')).toContain('width: 1368px')
            // 行在瓦片容器里铺满可用宽度，与表头的 1368px 同源。
            expect(wrapper.get('.asset-collection__tile--list').attributes('style')).toContain(
                'width: 1368px',
            )
            wrapper.unmount()
        } finally {
            if (descriptor) {
                Object.defineProperty(HTMLElement.prototype, 'clientWidth', descriptor)
            } else {
                Reflect.deleteProperty(HTMLElement.prototype, 'clientWidth')
            }
            globalThis.ResizeObserver = originalObserver
        }
    })

    it('列表选择框使用 xs 档位', () => {
        const wrapper = mountCollection('list')
        expect(wrapper.find('.asset-tile--list .px-select-mark--xs').exists()).toBe(true)
        wrapper.unmount()
    })

    it('模块列定义驱动表头与行的列数', async () => {
        const columns: AssetListColumn[] = [
            { key: 'select', labelKey: '', role: 'select', width: 36 },
            { key: 'thumb', labelKey: '', role: 'thumb', width: 40 },
            { key: 'title', labelKey: 'list.header.name', role: 'name', minWidth: 160 },
            { key: 'pages', labelKey: 'list.header.size', role: 'text', width: 72, align: 'end' },
        ]
        const wrapper = mountCollection('list', 2, { listColumns: columns })
        await nextFrame()
        expect(wrapper.findAll('.asset-collection__head-cell')).toHaveLength(4)
        const rowTemplate = gridTemplate(wrapper.get('.asset-tile--list').attributes('style') ?? '')
        expect(trackCount(rowTemplate)).toBe(4)
        wrapper.unmount()
    })

    it('矩阵布局显示缩放控件，瀑布流不显示', () => {
        const grid = mountCollection('grid')
        expect(grid.find('.asset-collection__zoom').exists()).toBe(true)
        grid.unmount()

        const masonry = mountCollection('masonry')
        expect(masonry.find('.asset-collection__zoom').exists()).toBe(false)
        masonry.unmount()
    })

    it('Ctrl+A 全选已加载资产', async () => {
        const wrapper = mountCollection('grid', 6)
        await wrapper.get('.asset-collection__scroller').trigger('keydown', {
            key: 'a',
            ctrlKey: true,
        })
        expect(wrapper.emitted('selection-change')?.[0]?.[0]).toEqual([
            'asset-0',
            'asset-1',
            'asset-2',
            'asset-3',
            'asset-4',
            'asset-5',
        ])
        wrapper.unmount()
    })

    it('ContextMenu 键为焦点行打开右键菜单', async () => {
        const wrapper = mountCollection('list', 2)
        await wrapper.get('.asset-collection__scroller').trigger('keydown', {
            key: 'ContextMenu',
        })
        const payload = wrapper.emitted('context-menu')?.[0]?.[0] as {
            asset: AssetSummary
            x: number
            y: number
        }
        expect(payload.asset.id).toBe('asset-0')
        expect(typeof payload.x).toBe('number')
        expect(typeof payload.y).toBe('number')
        wrapper.unmount()
    })

    it('Shift+F10 同样打开右键菜单', async () => {
        const wrapper = mountCollection('list', 2)
        await wrapper.get('.asset-collection__scroller').trigger('keydown', {
            key: 'F10',
            shiftKey: true,
        })
        expect(wrapper.emitted('context-menu')).toHaveLength(1)
        wrapper.unmount()
    })
})
