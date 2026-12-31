// @vitest-environment happy-dom
import { mount, type VueWrapper } from '@vue/test-utils'
import { nextTick } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import AssetCollection from '../../../../src/renderer/components/asset-view/AssetCollection.vue'
import type { AssetSummary } from '../../../../src/renderer/contracts'

vi.mock('../../../../src/renderer/util/i18n', () => ({ t: (key: string) => key }))

const TOTAL = 5000
const PAGE = 200

/** 生成有宽高差的测试资产，瀑布流才有不同高度。 */
function item(index: number): AssetSummary {
    return {
        id: String(index),
        albumId: 1,
        seq: index + 1,
        filename: `f${index}.jpg`,
        kind: 'image',
        mime: 'image/jpeg',
        size: 1000,
        addedAt: 0,
        takenAt: null,
        width: index % 4 === 0 ? 1000 : 1500,
        height: index % 4 === 0 ? 1400 : 1000,
        favorite: false,
        rating: 0,
        deletedAt: null,
    } as unknown as AssetSummary
}

const ALL = Array.from({ length: TOTAL }, (_, index) => item(index))

/** 渲染出的瓦片：相对下标、画布坐标与尺寸。 */
interface RenderedTile {
    readonly index: number
    readonly x: number
    readonly y: number
    readonly width: number
    readonly height: number
}

/** 等待若干宏任务，让 rAF、ResizeObserver 去抖与 Vue 更新都落地。 */
async function flush(ms = 70): Promise<void> {
    await nextTick()
    await new Promise((resolve) => setTimeout(resolve, ms))
    await nextTick()
}

/** 解析内联样式中的 translate3d 与宽高。 */
function readTiles(wrapper: VueWrapper): RenderedTile[] {
    const tiles: RenderedTile[] = []
    for (const tile of wrapper.findAll('.asset-collection__tile')) {
        const style = tile.attributes('style') ?? ''
        const transform = /translate3d\(([-\d.]+)px,\s*([-\d.]+)px/.exec(style)
        const width = /width:\s*([-\d.]+)px/.exec(style)
        const height = /height:\s*([-\d.]+)px/.exec(style)
        const stub = tile.find('asset-tile-stub')
        if (!transform || !width || !height || !stub.exists()) {
            continue
        }
        tiles.push({
            index: Number(stub.attributes('index')),
            x: Number(transform[1]),
            y: Number(transform[2]),
            width: Number(width[1]),
            height: Number(height[1]),
        })
    }
    return tiles
}

/** 任意两张瓦片不得重叠。 */
function expectNoOverlap(tiles: readonly RenderedTile[]): void {
    for (let left = 0; left < tiles.length; left += 1) {
        for (let right = left + 1; right < tiles.length; right += 1) {
            const a = tiles[left]!
            const b = tiles[right]!
            const apart =
                a.x + a.width <= b.x ||
                b.x + b.width <= a.x ||
                a.y + a.height <= b.y ||
                b.y + b.height <= a.y
            expect(apart).toBe(true)
        }
    }
}

const cleanups: (() => void)[] = []

afterEach(() => {
    for (const cleanup of cleanups.splice(0)) {
        cleanup()
    }
    document.body.innerHTML = ''
})

/**
 * 挂载资产集合并模拟宿主的分页行为：收到 seek 时换成目标页，追加时延长窗口。
 */
function mountCollection(layout: 'grid' | 'masonry', all: AssetSummary[] = ALL) {
    let width = 1200
    let height = 900
    const callbacks: ResizeObserverCallback[] = []
    const originalObserver = globalThis.ResizeObserver
    globalThis.ResizeObserver = class {
        constructor(callback: ResizeObserverCallback) {
            callbacks.push(callback)
        }
        observe(): void {}
        unobserve(): void {}
        disconnect(): void {}
    } as unknown as typeof ResizeObserver
    const widthDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth')
    const heightDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight')
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
        configurable: true,
        get: () => width,
    })
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
        configurable: true,
        get: () => height,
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

    let items = all.slice(0, PAGE)
    let startIndex = 0
    const wrapper = mount(AssetCollection, {
        attachTo: document.body,
        props: {
            items,
            startIndex,
            layout,
            total: all.length,
            hasMore: true,
        },
        global: { directives: { pxScrollbar: {} }, stubs: { AssetTile: true } },
    })
    cleanups.push(() => {
        wrapper.unmount()
    })

    let handledSeeks = 0
    /** 处理组件发出的 seek：按页替换窗口，与真实宿主一致。 */
    const processSeeks = (): void => {
        const events = wrapper.emitted('seek') ?? []
        while (handledSeeks < events.length) {
            const raw = Number(events[handledSeeks]?.[0])
            handledSeeks += 1
            const target = Math.max(0, Math.floor(raw))
            const offset = Math.floor(target / PAGE) * PAGE
            startIndex = offset
            items = all.slice(offset, offset + PAGE)
            void wrapper.setProps({ items, startIndex })
        }
    }
    /** 等异步更新并把挂起的 seek 处理完。 */
    const settle = async (ms = 70): Promise<void> => {
        await flush(ms)
        processSeeks()
        await flush(ms)
        processSeeks()
        await flush(ms)
    }
    /**
     * 模拟窗口尺寸变化：把新的 contentRect 推给所有 ResizeObserver 并等待稳定。
     *
     * @param nextWidth 新视口宽度
     * @param nextHeight 新视口高度
     */
    const resize = async (nextWidth: number, nextHeight: number): Promise<void> => {
        width = nextWidth
        height = nextHeight
        for (const callback of callbacks) {
            callback(
                [{ contentRect: { width, height } } as unknown as ResizeObserverEntry],
                {} as ResizeObserver,
            )
        }
        await settle()
        await settle()
    }
    const scroller = wrapper.get('.asset-collection__scroller').element as HTMLElement
    return {
        wrapper,
        scroller,
        settle,
        resize,
        get startIndex() {
            return startIndex
        },
        seekCount: (): number => wrapper.emitted('seek')?.length ?? 0,
    }
}

describe('资产集合窗口尺寸变化时保持视口锚点', () => {
    it('矩阵：滚动时同一资产复用同一个 DOM 瓦片，不因槽位换人产生位置跳动', async () => {
        const view = mountCollection('grid')
        await view.settle()
        const findTile = (index: number): HTMLElement | undefined =>
            view.wrapper
                .findAll('.asset-collection__tile')
                .find((tile) => tile.find('asset-tile-stub').attributes('index') === String(index))
                ?.element as HTMLElement | undefined

        view.scroller.scrollTop = 1800
        view.scroller.dispatchEvent(new Event('scroll'))
        await view.settle()
        const before = findTile(120)
        expect(before).toBeDefined()
        expect(readTiles(view.wrapper).some((tile) => tile.index === 120)).toBe(true)

        view.scroller.scrollTop = 1900
        view.scroller.dispatchEvent(new Event('scroll'))
        await view.settle()
        const after = findTile(120)
        expect(after).toBeDefined()
        expect(after).toBe(before)
        expectNoOverlap(readTiles(view.wrapper))
    })

    it('矩阵：跨区等待新窗口时在可见区铺骨架占位，不出现整屏空白', async () => {
        const view = mountCollection('grid')
        await view.settle()

        view.scroller.scrollTop = 60000
        view.scroller.dispatchEvent(new Event('scroll'))
        await nextTick()
        await new Promise((resolve) => setTimeout(resolve, 70))
        await nextTick()

        const waiting = view.wrapper.findAll('.asset-collection__waiting')
        expect(waiting.length).toBeGreaterThan(0)
        const style = waiting[0]!.attributes('style') ?? ''
        const y = Number(/translate3d\([-\d.]+px,\s*([-\d.]+)px/.exec(style)?.[1])
        expect(y).toBeGreaterThanOrEqual(59000)
        expect(y).toBeLessThan(61000)

        await view.settle()
        expect(view.wrapper.findAll('.asset-collection__waiting')).toHaveLength(0)
    })

    it('矩阵：加载下一页时不渲染加载中浮层', async () => {
        const view = mountCollection('grid')
        await view.settle()
        await view.wrapper.setProps({ loadingMore: true })
        await nextTick()
        expect(view.wrapper.find('.asset-collection__filling').exists()).toBe(false)
        expect(view.wrapper.find('.asset-collection__footer').exists()).toBe(false)
    })

    it('矩阵：拖动到远处后再缩放窗口，视口仍停在原来的资产上而不是跳到别的页', async () => {
        const view = mountCollection('grid')
        await view.settle()
        // 刷新后滚动到远处：使用 seek 换窗口，模拟大相册里拖动滚动条。
        view.scroller.scrollTop = 60000
        view.scroller.dispatchEvent(new Event('scroll'))
        await view.settle()
        expect(view.seekCount()).toBe(1)
        expect(view.startIndex).toBe(3200)
        const before = readTiles(view.wrapper)
        const anchor = before.find((tile) => tile.index === 80)
        expect(anchor).toBeDefined()
        expectNoOverlap(before)

        await view.resize(700, 700)
        // 变窄后不再换页：窗口起点与 seek 次数都不变。
        expect(view.seekCount()).toBe(1)
        expect(view.startIndex).toBe(3200)
        const narrow = readTiles(view.wrapper)
        expect(narrow.some((tile) => tile.index === 80)).toBe(true)
        expectNoOverlap(narrow)
        // 锚点资产重新排到新的行后，仍然从视口顶部开始显示。
        const anchorRowTop = narrow.find((tile) => tile.index === 80)!.y
        expect(view.scroller.scrollTop).toBeGreaterThanOrEqual(anchorRowTop)
        expect(view.scroller.scrollTop).toBeLessThan(anchorRowTop + 200)

        await view.resize(1600, 1000)
        expect(view.seekCount()).toBe(1)
        expect(view.startIndex).toBe(3200)
        const wide = readTiles(view.wrapper)
        expect(wide.some((tile) => tile.index === 80)).toBe(true)
        expectNoOverlap(wide)
    })

    it('瀑布流：窗口尺寸变化后同一张封面仍在视口内，不会反复换页跳动', async () => {
        const view = mountCollection('masonry')
        await view.settle()
        view.scroller.scrollTop = 60000
        view.scroller.dispatchEvent(new Event('scroll'))
        await view.settle()
        expect(view.seekCount()).toBe(1)
        const tileBefore = readTiles(view.wrapper)
        expect(tileBefore.length).toBeGreaterThan(0)
        // 记下视口顶部附近、实际被看到的那张瓦片。
        const anchor = tileBefore
            .filter((tile) => tile.y + tile.height > view.scroller.scrollTop)
            .sort((left, right) => left.y - right.y)[0]
        expect(anchor).toBeDefined()
        const anchorIndex = anchor!.index
        const startBefore = view.startIndex

        await view.resize(800, 800)
        expect(view.seekCount()).toBe(1)
        expect(view.startIndex).toBe(startBefore)
        const narrow = readTiles(view.wrapper)
        expectNoOverlap(narrow)
        const moved = narrow.find((tile) => tile.index === anchorIndex)
        expect(moved).toBeDefined()
        // 同一张瓦片仍被视口顶部命中（顶部偏移保留），而不是落到视口外。
        expect(moved!.y).toBeLessThanOrEqual(view.scroller.scrollTop)
        expect(moved!.y + moved!.height).toBeGreaterThan(view.scroller.scrollTop)

        await view.resize(1500, 900)
        expect(view.seekCount()).toBe(1)
        const wide = readTiles(view.wrapper)
        expectNoOverlap(wide)
        const movedAgain = wide.find((tile) => tile.index === anchorIndex)
        expect(movedAgain).toBeDefined()
        expect(movedAgain!.y).toBeLessThanOrEqual(view.scroller.scrollTop)
        expect(movedAgain!.y + movedAgain!.height).toBeGreaterThan(view.scroller.scrollTop)
    })
})

describe('瀑布流跨区跳转', () => {
    it('拖到远处后以到达位置为新窗口起点，不因平均高度估算反复换页', async () => {
        const varied = Array.from({ length: TOTAL }, (_, index) => ({
            ...item(index),
            width: index < 400 ? 1000 : 1500,
            height: index < 400 ? 1400 : 1000,
        })) as AssetSummary[]
        const view = mountCollection('masonry', varied)
        await view.settle()

        view.scroller.scrollTop = 50000
        view.scroller.dispatchEvent(new Event('scroll'))
        await view.settle()

        expect(view.seekCount()).toBe(1)
        const tiles = readTiles(view.wrapper)
        expect(tiles.length).toBeGreaterThan(0)
        const viewTop = view.scroller.scrollTop
        expect(tiles.some((tile) => tile.y + tile.height > viewTop && tile.y < viewTop + 900)).toBe(
            true,
        )
        const minY = Math.min(...tiles.map((tile) => tile.y))
        expect(minY).toBeGreaterThan(viewTop - 1200)
        expect(minY).toBeLessThanOrEqual(viewTop + 600)
        expectNoOverlap(tiles)
    })
})
