// @vitest-environment happy-dom
import { mount, type VueWrapper } from '@vue/test-utils'
import { nextTick } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import AssetCollection from '../../../../src/renderer/components/asset-view/AssetCollection.vue'
import type { AssetSummary } from '../../../../src/renderer/contracts'

vi.mock('../../../../src/renderer/util/i18n', () => ({ t: (key: string) => key }))

const PAGE = 200
const TOTAL = 1200

function item(index: number): AssetSummary {
    return {
        id: String(index),
        albumId: 1,
        seq: index + 1,
        filename: `f${index}.jpg`,
        kind: 'image',
        size: 1000,
        addedAt: 0,
        takenAt: null,
        width: index % 3 === 0 ? 1000 : 1500,
        height: index % 3 === 0 ? 1400 : 1000,
        favorite: false,
        deletedAt: null,
        thumbUrl: null,
    } as unknown as AssetSummary
}

const ALL = Array.from({ length: TOTAL }, (_, index) => item(index))

interface TileSnapshot {
    readonly index: number
    readonly y: number
    readonly element: Element
}

function readTiles(wrapper: VueWrapper): TileSnapshot[] {
    const tiles: TileSnapshot[] = []
    for (const tile of wrapper.findAll('.asset-collection__tile')) {
        const style = tile.attributes('style') ?? ''
        const transform = /translate3d\([-\d.]+px,\s*([-\d.]+)px/.exec(style)
        const stub = tile.find('asset-tile-stub')
        if (!transform || !stub.exists()) {
            continue
        }
        tiles.push({
            index: Number(stub.attributes('index')),
            y: Number(transform[1]),
            element: tile.element,
        })
    }
    return tiles
}

async function flush(ms = 30): Promise<void> {
    await nextTick()
    await new Promise((resolve) => setTimeout(resolve, ms))
    await nextTick()
}

const cleanups: (() => void)[] = []
afterEach(() => {
    for (const cleanup of cleanups.splice(0)) {
        cleanup()
    }
    document.body.innerHTML = ''
})

function mountCollection(): { wrapper: VueWrapper; scroller: HTMLElement } {
    const originalObserver = globalThis.ResizeObserver
    globalThis.ResizeObserver = class {
        observe(): void {}
        unobserve(): void {}
        disconnect(): void {}
    } as unknown as typeof ResizeObserver
    const widthDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth')
    const heightDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight')
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
        configurable: true,
        get: () => 1200,
    })
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
        configurable: true,
        get: () => 900,
    })
    cleanups.push(() => {
        globalThis.ResizeObserver = originalObserver
        if (widthDescriptor) {
            Object.defineProperty(HTMLElement.prototype, 'clientWidth', widthDescriptor)
        } else {
            Reflect.deleteProperty(HTMLElement.prototype, 'clientWidth')
        }
        if (heightDescriptor) {
            Object.defineProperty(HTMLElement.prototype, 'clientHeight', heightDescriptor)
        } else {
            Reflect.deleteProperty(HTMLElement.prototype, 'clientHeight')
        }
    })

    const wrapper = mount(AssetCollection, {
        attachTo: document.body,
        props: {
            items: ALL.slice(0, PAGE),
            startIndex: 0,
            layout: 'masonry',
            total: TOTAL,
            hasMore: true,
        },
        global: { directives: { pxScrollbar: {} }, stubs: { AssetTile: true } },
    })
    cleanups.push(() => wrapper.unmount())
    const scroller = wrapper.get('.asset-collection__scroller').element as HTMLElement
    return { wrapper, scroller }
}

describe('瀑布流向上续页', () => {
    it('把上一页拼在窗口前面时复用已有瓦片 DOM 并保持旧内容位置', async () => {
        const { wrapper, scroller } = mountCollection()

        // 模拟跨区跳转后窗口从第 200 项开始、滚动位置停在中部。
        scroller.scrollTop = 50000
        scroller.dispatchEvent(new Event('scroll'))
        await flush()
        await wrapper.setProps({ items: ALL.slice(PAGE, PAGE * 2), startIndex: PAGE })
        await flush()

        const before = readTiles(wrapper)
        const oldFirst = before.find((tile) => tile.index === 0)
        expect(oldFirst).toBeDefined()

        // 向上续页：宿主把上一页拼到当前窗口前面，startIndex 回到 0。
        await wrapper.setProps({ items: ALL.slice(0, PAGE * 2), startIndex: 0 })
        await flush()

        const after = readTiles(wrapper)
        const newFirstOfOld = after.find((tile) => tile.index === PAGE)
        expect(newFirstOfOld).toBeDefined()
        expect(newFirstOfOld?.element).toBe(oldFirst?.element)
        expect(Math.abs((newFirstOfOld?.y ?? 0) - (oldFirst?.y ?? 0))).toBeLessThanOrEqual(1)
    })
})
