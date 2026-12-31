import { effectScope, nextTick, ref } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AssetSummary } from '../../../../src/renderer/contracts'
import { useViewerDisplay } from '../../../../src/renderer/util/viewer/use-viewer-display'

interface Deferred {
    resolve: () => void
    reject: (reason?: unknown) => void
}

const originalImage = globalThis.Image
const pending = new Map<string, Deferred>()
const created: FakeImage[] = []

class FakeImage {
    src = ''

    constructor() {
        created.push(this)
    }

    decode(): Promise<void> {
        const url = this.src
        return new Promise<void>((resolve, reject) => {
            pending.set(url, { resolve, reject })
        })
    }
}

function asset(extra: Partial<AssetSummary> = {}): AssetSummary {
    return {
        id: '1:1',
        albumId: 1,
        seq: 1,
        filename: 'photo.jpg',
        kind: 'image',
        width: 4000,
        height: 3000,
        size: 1000,
        takenAt: null,
        addedAt: null,
        favorite: false,
        thumbUrl: 'medium-540',
        thumbUrls: { 540: 'medium-540', 1200: 'large-1200' },
        originalUrl: 'original-file',
        previewUrl: null,
        ...extra,
    }
}

function mountDisplay(initial: AssetSummary | null) {
    const current = ref<AssetSummary | null>(initial)
    const scope = effectScope()
    const state = scope.run(() =>
        useViewerDisplay({
            current: () => current.value,
            items: () => [],
            index: () => 0,
            imageEl: () => null,
            viewerDefaultZoom: ref('fit'),
            devicePixelRatio: ref(1),
            setScale: vi.fn(),
            syncTransform: vi.fn(),
            onAssetChanged: vi.fn(),
            onRequestMore: vi.fn(),
        }),
    )
    if (!state) {
        throw new Error('viewer display scope setup failed')
    }
    return { current, state, scope }
}

async function flush(): Promise<void> {
    await nextTick()
    await new Promise((resolve) => setTimeout(resolve, 0))
}

afterEach(() => {
    pending.clear()
    created.length = 0
    globalThis.Image = originalImage
})

describe('本地查看器原图渐进替换', () => {
    it('先上大图，原图解码完成后再无缝替换', async () => {
        globalThis.Image = FakeImage as unknown as typeof Image
        const view = mountDisplay(asset())
        await flush()
        expect(pending.has('large-1200')).toBe(true)
        expect(pending.has('original-file')).toBe(true)

        pending.get('large-1200')?.resolve()
        await flush()
        expect(view.state.displayUrl.value).toBe('large-1200')
        expect(view.state.imageLoaded.value).toBe(true)

        pending.get('original-file')?.resolve()
        await flush()
        expect(view.state.displayUrl.value).toBe('original-file')
        expect(view.state.imageLoaded.value).toBe(true)
        view.scope.stop()
    })

    it('原图先完成时直接上原图并放弃大图', async () => {
        globalThis.Image = FakeImage as unknown as typeof Image
        const view = mountDisplay(asset())
        await flush()

        pending.get('original-file')?.resolve()
        await flush()
        expect(view.state.displayUrl.value).toBe('original-file')
        expect(view.state.imageLoaded.value).toBe(true)
        expect(created.find((loader) => loader.src === 'large-1200')).toBeUndefined()
        view.scope.stop()
    })
})
