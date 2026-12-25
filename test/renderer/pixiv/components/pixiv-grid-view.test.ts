// @vitest-environment happy-dom
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PixivCardItem } from '../../../../src/renderer/pixiv/components/pixiv-card'
import PixivGridView from '../../../../src/renderer/pixiv/components/PixivGridView.vue'

vi.mock('../../../../src/renderer/util/i18n', () => ({
    t: (key: string) => key,
}))

/** 当前挂载实例。 */
let wrapper: ReturnType<typeof mount> | null = null

/** 构造一张最小卡片。 */
function card(id: string): PixivCardItem {
    return {
        illustId: id,
        title: '标题 ' + id,
        userName: '画师',
        pageCount: 2,
        tags: [],
        isUgoira: false,
        missing: false,
        localPages: 0,
        bookmarked: false,
        coverUrl: null,
        localAlbumId: null,
        localSeq: null,
        remoteUrl: '/pixiv/image/' + id,
        xRestrict: 0,
        coverAspect: 0.75,
        localState: 'online',
    }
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

/** 从内联样式里取出 grid-template-columns 的值。 */
function gridTemplate(style: string): string {
    return /grid-template-columns:\s*([^;]+)/.exec(style)?.[1]?.trim() ?? ''
}

/** 挂载列表视图；视口宽度固定为 900，避免依赖真实布局。 */
function mountGrid(layout: 'list' | 'grid', extra: Record<string, unknown> = {}) {
    const descriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth')
    const originalObserver = globalThis.ResizeObserver
    // happy-dom 在 HTMLElement 上定义 clientWidth，只覆盖 Element 会被遮住。
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
        configurable: true,
        get: () => 900,
    })
    globalThis.ResizeObserver = class {
        observe(): void {}
        unobserve(): void {}
        disconnect(): void {}
    } as unknown as typeof ResizeObserver
    const instance = mount(PixivGridView, {
        attachTo: document.body,
        props: {
            items: [card('100'), card('101'), card('102')],
            layout,
            selectable: true,
            selectedIds: [],
            loading: false,
            error: null,
            loadingMore: false,
            hasMore: false,
            busy: false,
            progressLabel: 'loading',
            emptyDescription: 'empty',
            loadingText: 'loading',
            errorTitle: 'error',
            retryText: 'retry',
            endText: 'end',
            total: 3,
            ...extra,
        },
        global: {
            directives: { pxScrollbar: {} },
            stubs: {
                PixivRemoteThumb: true,
                PixivWorkCard: true,
            },
        },
    })
    wrapper = instance
    if (descriptor) {
        Object.defineProperty(HTMLElement.prototype, 'clientWidth', descriptor)
    } else {
        Reflect.deleteProperty(HTMLElement.prototype, 'clientWidth')
    }
    globalThis.ResizeObserver = originalObserver
    return instance
}

afterEach(() => {
    wrapper?.unmount()
    wrapper = null
    document.body.innerHTML = ''
})

describe('PixivGridView 列表复用共享表头与选择', () => {
    it('列表布局渲染共用表头，且没有全选框', async () => {
        const view = mountGrid('list')
        await nextFrame()
        expect(view.find('.asset-collection__head').exists()).toBe(true)
        expect(view.find('.asset-collection__head [role="checkbox"]').exists()).toBe(false)
        expect(view.findAll('.asset-collection__head-cell')).toHaveLength(6)
    })

    it('表头与行共用同一份列模板', async () => {
        const view = mountGrid('list')
        await nextFrame()
        const head = gridTemplate(view.get('.asset-collection__head-row').attributes('style') ?? '')
        const row = gridTemplate(view.get('.asset-tile--list').attributes('style') ?? '')
        expect(head).toBe(row)
        expect(trackCount(head)).toBe(6)
    })

    it('行内选择框为 xs 档位，选择变化通过事件上报', async () => {
        const view = mountGrid('list')
        const mark = view.get('.asset-tile--list .px-select-mark--xs')
        await mark.trigger('click')
        expect(view.emitted('selection-change')?.[0]?.[0]).toEqual(['100'])
    })

    it('ContextMenu 键打开右键菜单并提供当前场景动作', async () => {
        const view = mountGrid('list')
        await view.get('.asset-collection__scroller').trigger('keydown', {
            key: 'ContextMenu',
        })
        await view.vm.$nextTick()
        const menu = document.body.querySelector('.px-context-menu')
        expect(menu).not.toBeNull()
        expect(menu?.textContent).toContain('menu.open')
        expect(menu?.textContent).toContain('pixiv.bulk.bookmark')
        expect(menu?.textContent).toContain('pixiv.bulk.downloadOne')
    })

    it('网格布局不启用共享表头，仍由卡片勾选', () => {
        const view = mountGrid('grid')
        expect(view.find('.asset-collection__head').exists()).toBe(false)
        expect(view.find('.asset-tile').exists()).toBe(false)
        expect(view.find('pixiv-work-card-stub').exists()).toBe(true)
    })
})
