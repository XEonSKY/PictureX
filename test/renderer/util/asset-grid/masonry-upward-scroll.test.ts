// @vitest-environment happy-dom
import { mount, type VueWrapper } from '@vue/test-utils'
import { nextTick } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import AssetCollection from '../../../../src/renderer/components/asset-view/AssetCollection.vue'
import type { AssetSummary } from '../../../../src/renderer/contracts'

vi.mock('../../../../src/renderer/util/i18n', () => ({ t: (key: string) => key }))

const TOTAL = 5000
const PAGE = 200
/** 视口高度按 16px 量化，底部覆盖断言留出量化误差。 */
const VIEWPORT_QUANTUM_TOLERANCE = 8
/** 列表顶部保留 gutter 留白，滚动到 0 时首行从 gutter 之后开始。 */
const TOP_GUTTER_TOLERANCE = 24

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
        width: index % 4 === 0 ? 1000 : 1500,
        height: index % 4 === 0 ? 1400 : 1000,
        favorite: false,
        deletedAt: null,
        thumbUrl: null,
        originalUrl: null,
        previewUrl: null,
    } as unknown as AssetSummary
}

const ALL = Array.from({ length: TOTAL }, (_, index) => item(index))

async function flush(ms = 60): Promise<void> {
    await nextTick()
    await new Promise((resolve) => setTimeout(resolve, ms))
    await nextTick()
}

interface RenderedTile {
    index: number
    x: number
    y: number
    width: number
    height: number
}

function readTiles(wrapper: VueWrapper): RenderedTile[] {
    const tiles: RenderedTile[] = []
    for (const tile of wrapper.findAll('.asset-collection__tile')) {
        const style = tile.attributes('style') ?? ''
        const transform = /translate3d\(([-\d.]+)px,\s*([-\d.]+)px/.exec(style)
        const width = /width:\s*([-\d.]+)px/.exec(style)
        const height = /height:\s*([-\d.]+)px/.exec(style)
        const stub = tile.find('asset-tile-stub')
        if (!transform || !width || !height || !stub.exists()) continue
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

const cleanups: (() => void)[] = []
afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup()
    document.body.innerHTML = ''
})

function mountCollection() {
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

    let items = ALL.slice(0, PAGE)
    let startIndex = 0
    const wrapper = mount(AssetCollection, {
        attachTo: document.body,
        props: { items, startIndex, layout: 'masonry', total: ALL.length, hasMore: true },
        global: { directives: { pxScrollbar: {} }, stubs: { AssetTile: true } },
    })
    cleanups.push(() => wrapper.unmount())

    let handled = 0
    const processSeeks = (): void => {
        const events = wrapper.emitted('seek') ?? []
        while (handled < events.length) {
            const target = Math.max(0, Math.floor(Number(events[handled]?.[0])))
            handled += 1
            const offset = Math.floor(target / PAGE) * PAGE
            startIndex = offset
            items = ALL.slice(offset, offset + PAGE)
            void wrapper.setProps({ items, startIndex })
        }
    }
    const settle = async (ms = 70): Promise<void> => {
        await flush(ms)
        processSeeks()
        await flush(ms)
        processSeeks()
        await flush(ms)
    }
    const scroller = wrapper.get('.asset-collection__scroller').element as HTMLElement
    return {
        wrapper,
        scroller,
        settle,
        get startIndex() {
            return startIndex
        },
        seekCount: (): number => wrapper.emitted('seek')?.length ?? 0,
    }
}

describe('瀑布流拖动滚动条后向上滚动', () => {
    it('向上滚动以落点位置为基线，不反复重排窗口', async () => {
        const view = mountCollection()
        await view.settle()

        // 拖动滚动条到远处。
        view.scroller.scrollTop = 50000
        view.scroller.dispatchEvent(new Event('scroll'))
        await view.settle()
        const baselineScrollTop = view.scroller.scrollTop
        const baselineStart = view.startIndex
        const baselineSeekCount = view.seekCount()
        expect(baselineScrollTop).toBe(50000)
        expect(baselineStart).toBe(1200)
        expect(baselineSeekCount).toBe(1)
        const baselineTiles = readTiles(view.wrapper)
        expect(Math.min(...baselineTiles.map((tile) => tile.y))).toBeLessThanOrEqual(
            baselineScrollTop,
        )
        expect(
            Math.max(...baselineTiles.map((tile) => tile.y + tile.height)),
        ).toBeGreaterThanOrEqual(baselineScrollTop + 900 - VIEWPORT_QUANTUM_TOLERANCE)

        const history: Array<{
            step: number
            scrollTop: number
            startIndex: number
            seeks: number
            targets: number[]
            covered: boolean
            minY: number
            maxBottom: number
        }> = []
        let seenSeeks = view.seekCount()
        let lastUpwardTarget = Number.POSITIVE_INFINITY
        let lastStart = baselineStart
        for (let step = 1; step <= 15; step += 1) {
            view.scroller.scrollTop -= 600
            view.scroller.dispatchEvent(new Event('scroll'))
            await view.settle(50)
            const tiles = readTiles(view.wrapper)
            const visible = tiles.filter(
                (tile) =>
                    tile.y + tile.height > view.scroller.scrollTop &&
                    tile.y < view.scroller.scrollTop + 900,
            ).length
            const allSeeks = (view.wrapper.emitted('seek') ?? []).map((entry) => Number(entry[0]))
            const newTargets = allSeeks.slice(seenSeeks)
            for (const target of newTargets) {
                expect(target).toBeLessThan(lastUpwardTarget)
                lastUpwardTarget = target
            }
            expect(view.startIndex).toBeLessThanOrEqual(lastStart)
            lastStart = view.startIndex
            const minY = Math.min(...tiles.map((tile) => tile.y))
            const maxBottom = Math.max(...tiles.map((tile) => tile.y + tile.height))
            history.push({
                step,
                scrollTop: view.scroller.scrollTop,
                startIndex: view.startIndex,
                seeks: view.seekCount(),
                targets: newTargets,
                covered:
                    visible > 0 &&
                    minY <= view.scroller.scrollTop &&
                    maxBottom >= view.scroller.scrollTop + 900 - VIEWPORT_QUANTUM_TOLERANCE,
                minY,
                maxBottom,
            })
            seenSeeks = allSeeks.length
        }
        expect(history.every((entry) => entry.covered)).toBe(true)
        expect(history.length).toBe(15)
        // 拖动滚动条后的落点仍是后续向上滚动的基线。
        expect(baselineTiles.length).toBeGreaterThan(0)
        expect(view.startIndex).toBeLessThan(baselineStart)
    })

    it('向上回到第一页时映射到真实列表顶部，不留下顶部空白或跳回旧锚点', async () => {
        const view = mountCollection()
        await view.settle()

        view.scroller.scrollTop = 15000
        view.scroller.dispatchEvent(new Event('scroll'))
        await view.settle()
        expect(view.startIndex).toBe(200)

        for (let step = 0; step < 15; step += 1) {
            view.scroller.scrollTop = Math.max(0, view.scroller.scrollTop - 600)
            view.scroller.dispatchEvent(new Event('scroll'))
            await view.settle(50)
            const tiles = readTiles(view.wrapper)
            expect(Math.min(...tiles.map((tile) => tile.y))).toBeLessThanOrEqual(
                view.scroller.scrollTop + TOP_GUTTER_TOLERANCE,
            )
            expect(Math.max(...tiles.map((tile) => tile.y + tile.height))).toBeGreaterThanOrEqual(
                view.scroller.scrollTop + 900 - VIEWPORT_QUANTUM_TOLERANCE,
            )
        }
        expect(view.startIndex).toBe(0)
        expect(view.scroller.scrollTop).toBeLessThan(1500)
    })
})
