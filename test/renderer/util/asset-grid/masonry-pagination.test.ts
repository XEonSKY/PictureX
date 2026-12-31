// @vitest-environment happy-dom
import { mount, type VueWrapper } from '@vue/test-utils'
import { computed, defineComponent, h, nextTick, onMounted, ref, shallowRef, triggerRef } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import AssetCollection from '../../../../src/renderer/components/asset-view/AssetCollection.vue'
import type { AssetSummary } from '../../../../src/renderer/contracts'
import { nextAssetPageItems } from '../../../../src/renderer/util/home/asset-list'

vi.mock('../../../../src/renderer/util/i18n', () => ({ t: (key: string) => key }))

const TOTAL = 1200
const PAGE = 200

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

interface RenderedTile {
    readonly index: number
    readonly width: number
    readonly height: number
}

async function flush(ms = 40): Promise<void> {
    await nextTick()
    await new Promise((resolve) => setTimeout(resolve, ms))
    await nextTick()
}

function readTiles(wrapper: VueWrapper): RenderedTile[] {
    const tiles: RenderedTile[] = []
    for (const tile of wrapper.findAll('.asset-collection__tile')) {
        const style = tile.attributes('style') ?? ''
        const width = /width:\s*([-\d.]+)px/.exec(style)
        const height = /height:\s*([-\d.]+)px/.exec(style)
        const stub = tile.find('asset-tile-stub')
        if (!width || !height || !stub.exists()) {
            continue
        }
        tiles.push({
            index: Number(stub.attributes('index')),
            width: Number(width[1]),
            height: Number(height[1]),
        })
    }
    return tiles
}

const cleanups: (() => void)[] = []
afterEach(() => {
    for (const cleanup of cleanups.splice(0)) {
        cleanup()
    }
    document.body.innerHTML = ''
})

function mountCollection(): {
    wrapper: VueWrapper
    scroller: HTMLElement
    loadedCount: () => number
    settle: (ms?: number) => Promise<void>
} {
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
    const wrapper = mount(AssetCollection, {
        attachTo: document.body,
        props: {
            items,
            startIndex: 0,
            layout: 'masonry',
            total: ALL.length,
            hasMore: true,
        },
        global: { directives: { pxScrollbar: {} }, stubs: { AssetTile: true } },
    })
    cleanups.push(() => wrapper.unmount())

    let handled = 0
    const processLoadMore = async (): Promise<void> => {
        const events = wrapper.emitted('load-more') ?? []
        while (handled < events.length) {
            handled += 1
            items = ALL.slice(0, Math.min(ALL.length, items.length + PAGE))
            await wrapper.setProps({
                items,
                hasMore: items.length < ALL.length,
            })
        }
    }
    const settle = async (ms = 40): Promise<void> => {
        await flush(ms)
        await processLoadMore()
        await flush(ms)
        await processLoadMore()
    }
    const scroller = wrapper.get('.asset-collection__scroller').element as HTMLElement
    return {
        wrapper,
        scroller,
        loadedCount: () => items.length,
        settle,
    }
}

describe('瀑布流连续滚动分页', () => {
    it('滚动时持续追加，不会停在某一页，也不会退化成等宽方块', async () => {
        const view = mountCollection()
        await view.settle()
        expect(view.loadedCount()).toBeGreaterThanOrEqual(PAGE)

        let scrollTop = 0
        for (let step = 0; step < 80; step += 1) {
            if (view.loadedCount() >= TOTAL) {
                break
            }
            scrollTop += 900
            view.scroller.scrollTop = scrollTop
            view.scroller.dispatchEvent(new Event('scroll'))
            await view.settle(50)
            const tiles = readTiles(view.wrapper)
            if (tiles.length > 0) {
                expect(tiles.some((tile) => tile.height !== tile.width)).toBe(true)
            }
        }
        expect(view.loadedCount()).toBe(TOTAL)
    })

    it('宿主原地追加分页（shallowRef + triggerRef）时仍能继续布局和渲染新瓦片', async () => {
        const originalObserver = globalThis.ResizeObserver
        globalThis.ResizeObserver = class {
            observe(): void {}
            unobserve(): void {}
            disconnect(): void {}
        } as unknown as typeof ResizeObserver
        const widthDescriptor = Object.getOwnPropertyDescriptor(
            HTMLElement.prototype,
            'clientWidth',
        )
        const heightDescriptor = Object.getOwnPropertyDescriptor(
            HTMLElement.prototype,
            'clientHeight',
        )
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

        const assets = shallowRef<AssetSummary[]>(ALL.slice(0, PAGE))
        let loaded = PAGE
        const cursor = ref<string | null>('next')
        const loadingMore = ref(false)
        let requestCount = 0

        const Host = defineComponent({
            setup() {
                const merged = computed(() => (loaded >= TOTAL ? [...assets.value] : assets.value))
                const loadMore = (): void => {
                    if (!cursor.value || loadingMore.value) {
                        return
                    }
                    requestCount += 1
                    loadingMore.value = true
                    void new Promise<void>((resolve) => setTimeout(resolve, 10)).then(() => {
                        const next = ALL.slice(loaded, loaded + PAGE)
                        loaded += next.length
                        assets.value = nextAssetPageItems(assets.value, next, true)
                        triggerRef(assets)
                        if (loaded >= TOTAL) {
                            cursor.value = null
                        }
                        loadingMore.value = false
                    })
                }
                onMounted(loadMore)
                return () =>
                    h(AssetCollection, {
                        items: merged.value,
                        startIndex: 0,
                        layout: 'masonry',
                        total: TOTAL,
                        hasMore: cursor.value !== null,
                        loadingMore: loadingMore.value,
                        onLoadMore: loadMore,
                    })
            },
        })

        const wrapper = mount(Host, {
            attachTo: document.body,
            global: { directives: { pxScrollbar: {} }, stubs: { AssetTile: true } },
        })
        cleanups.push(() => wrapper.unmount())

        const scroller = wrapper.get('.asset-collection__scroller').element as HTMLElement
        for (let step = 0; step < 30 && loaded < TOTAL; step += 1) {
            scroller.scrollTop += 600
            scroller.dispatchEvent(new Event('scroll'))
            await flush(60)
        }

        scroller.scrollTop = 16000
        scroller.dispatchEvent(new Event('scroll'))
        await flush(80)

        const rendered = readTiles(wrapper)
        expect(loaded).toBeGreaterThan(PAGE)
        expect(requestCount).toBeGreaterThan(0)
        expect(rendered.length).toBeGreaterThan(0)
        expect(rendered.some((tile) => tile.index >= PAGE)).toBe(true)
    })
})
