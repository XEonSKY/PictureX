// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'
import type { AssetSummary } from '../../../src/renderer/contracts'

vi.mock('../../../src/renderer/util/i18n', () => ({
    t: (key: string) => key,
    registerMessages: vi.fn(),
}))
vi.mock('../../../src/renderer/components/viewer/ViewerOverlay.vue', () => ({
    default: { name: 'ViewerOverlay', template: '<div />' },
}))
vi.mock('../../../src/renderer/util/engine', () => ({
    listDuplicateGroups: vi.fn(async () => ({
        items: [[asset]],
        total: 1,
        truncated: false,
    })),
    listSimilarGroups: vi.fn(async () => ({ items: [], total: 0, truncated: false })),
    cleanupDuplicateGroup: vi.fn(async () => ({ removed: 0 })),
}))

const asset: AssetSummary = {
    id: '1:1',
    albumId: 1,
    seq: 1,
    filename: 'a.jpg',
    kind: 'image',
    width: 1000,
    height: 1400,
    size: 1000,
    takenAt: null,
    addedAt: null,
    favorite: false,
    thumbUrl: 'u540',
    thumbUrls: { 540: 'u540', 1200: 'u1200' },
    originalUrl: 'orig',
    previewUrl: null,
}

describe('重复与相似页缩略图', () => {
    it('分组卡片使用多档缩略图并允许立即请求，不会停在空占位', async () => {
        const { default: GroupBoard } =
            await import('../../../src/renderer/components/GroupBoard.vue')
        const wrapper = mount(GroupBoard, {
            props: { albumId: 1, mode: 'duplicates' },
            global: {
                directives: { pxScrollbar: {} },
                stubs: {
                    AssetThumb: {
                        props: ['src', 'priority'],
                        template:
                            '<div class="thumb-stub" :data-src="src" :data-priority="priority" />',
                    },
                    ViewerOverlay: true,
                    PxDialog: true,
                },
            },
        })
        await flushPromises()

        const thumb = wrapper.get('.thumb-stub')
        expect(thumb.attributes('data-src')).toBe('u540')
        expect(thumb.attributes('data-priority')).not.toBe('lazy')
        wrapper.unmount()
    })
})
