import { nextTick, ref } from 'vue'
import { describe, expect, it } from 'vitest'
import type { AssetSummary } from '../../../../src/renderer/contracts'
import { useViewerCompare } from '../../../../src/renderer/util/viewer/use-viewer-compare.ts'
import { useViewerPanels } from '../../../../src/renderer/util/viewer/use-viewer-panels.ts'

/**
 * 造一张最小可用的图片资产。
 *
 * @param id 资产 ID
 * @returns 资产摘要
 */
function image(id: string): AssetSummary {
    return {
        id,
        albumId: 'aaaaaaaaaaaa',
        seq: 1,
        filename: id + '.jpg',
        kind: 'image',
        width: 100,
        height: 100,
        size: 1,
        takenAt: null,
        addedAt: 1767225600000,
        favorite: false,
        thumbUrl: null,
        thumbUrls: null,
        previewUrl: '/preview/' + id,
        originalUrl: '/original/' + id,
    }
}

describe('useViewerCompare', () => {
    it('按列表相邻项推断第二张，并在不可比对时自动退出', async () => {
        const items = ref<AssetSummary[]>([image('a'), image('b')])
        const index = ref(0)
        const pinned = ref<AssetSummary | null>(null)
        const isVideo = ref(false)
        const editing = ref(false)
        const compare = useViewerCompare({ items, index, pinned, isVideo, editing })

        expect(compare.target.value?.id).toBe('b')
        expect(compare.available.value).toBe(true)
        compare.setMode('overlay')
        expect(compare.mode.value).toBe('overlay')

        isVideo.value = true
        await nextTick()
        expect(compare.available.value).toBe(false)
        expect(compare.mode.value).toBe('off')
    })

    it('覆盖项、视频与编辑态都拒绝进入对比', () => {
        const items = ref<AssetSummary[]>([image('a'), image('b')])
        const index = ref(0)
        const pinned = ref<AssetSummary | null>(image('c'))
        const isVideo = ref(false)
        const editing = ref(false)
        const compare = useViewerCompare({ items, index, pinned, isVideo, editing })

        compare.setMode('side-by-side')
        expect(compare.mode.value).toBe('off')
        expect(compare.available.value).toBe(false)
    })

    it('不透明度夹在 0–100', () => {
        const compare = useViewerCompare({
            items: ref([image('a'), image('b')]),
            index: ref(0),
            pinned: ref(null),
            isVideo: ref(false),
            editing: ref(false),
        })
        compare.setOpacity(-20)
        expect(compare.opacity.value).toBe(0)
        compare.setOpacity(180)
        expect(compare.opacity.value).toBe(100)
        compare.setOpacity(33.4)
        expect(compare.opacity.value).toBe(33)
    })
})

describe('useViewerPanels', () => {
    /**
     * 造一份面板依赖。
     *
     * @param trash 是否回收站
     * @returns 依赖与面板状态
     */
    function setup(trash = false) {
        const matchedPanels = ref([{ key: 'pixiv' }])
        const panels = useViewerPanels({ trash: ref(trash), matchedPanels: matchedPanels as never })
        return { panels, matchedPanels }
    }

    it('详情、标签与相似共用抽屉位，任一时刻只开一个', () => {
        const { panels } = setup()
        panels.toggleInfo(null)
        expect(panels.infoOpen.value).toBe(true)
        panels.toggleTags()
        expect(panels.tagOpen.value).toBe(true)
        expect(panels.infoOpen.value).toBe(false)
        panels.toggleInfo('pixiv')
        expect(panels.infoOpen.value).toBe(true)
        expect(panels.tagOpen.value).toBe(false)
        expect(panels.panelOpen.value).toBe(true)
        panels.closePanels()
        expect(panels.panelOpen.value).toBe(false)
    })

    it('同一入口再次打开即收起', () => {
        const { panels } = setup()
        panels.toggleInfo('pixiv')
        panels.toggleInfo('pixiv')
        expect(panels.infoOpen.value).toBe(false)
    })

    it('回收站不允许打开详情与标签', () => {
        const { panels } = setup(true)
        panels.toggleInfo(null)
        panels.toggleTags()
        expect(panels.panelOpen.value).toBe(false)
    })

    it('第一个模块扩展页作为默认页打开', () => {
        const { panels } = setup()
        panels.toggleFirstPanel()
        expect(panels.infoOpen.value).toBe(true)
        expect(panels.infoPreferredPage.value).toBe('pixiv')
    })
})
