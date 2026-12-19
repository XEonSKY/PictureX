import { describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import type { AssetSummary } from '../../../../src/renderer/contracts'
import { useViewerActions } from '../../../../src/renderer/util/viewer/use-viewer-actions.ts'

vi.mock('../../../../src/renderer/util/api/ai.ts', () => ({
    tagAlbumAssets: vi.fn(async () => ({ tagged: 2 })),
}))

/** 构造测试资产。 */
function asset(overrides: Partial<AssetSummary> = {}): AssetSummary {
    return {
        id: 'a',
        albumId: 'album',
        seq: 1,
        kind: 'image',
        favorite: false,
        originalUrl: 'pxasset://x',
        ...overrides,
    } as AssetSummary
}

/** 构造最小依赖。 */
function setup(current: AssetSummary | null, trash = false) {
    const infoOpen = ref(false)
    const tagOpen = ref(false)
    const similarOpen = ref(false)
    const jumpTo = vi.fn()
    const onRestore = vi.fn()
    const onFavorite = vi.fn()
    const onRemove = vi.fn()
    const requestClose = vi.fn()
    const openEditor = vi.fn()
    const openSaveAs = vi.fn()
    const onTagsChanged = vi.fn()
    const actions = useViewerActions({
        current: () => current,
        index: () => 2,
        totalCount: () => 10,
        jumpTo,
        trash: () => trash,
        editing: () => false,
        matchedPanels: () => [{ key: 'demo', labelKey: 'viewer.info' }],
        panels: {
            infoOpen,
            tagOpen,
            similarOpen,
            toggleInfo: (page) => {
                infoOpen.value = page === null ? !infoOpen.value : true
            },
        },
        copyImage: vi.fn(async () => {}),
        openEditor,
        openSaveAs,
        requestClose,
        onRestore,
        onFavorite,
        onRemove,
        onTagsChanged,
    })
    return {
        actions,
        infoOpen,
        tagOpen,
        similarOpen,
        jumpTo,
        onRestore,
        onFavorite,
        onRemove,
        requestClose,
        openEditor,
        openSaveAs,
        onTagsChanged,
    }
}

describe('useViewerActions', () => {
    it('右键菜单按资产类型与上下文拼装', () => {
        const image = setup(asset())
        expect(image.actions.menuItems.value.map((item) => item.key)).toEqual([
            'copy',
            'edit',
            'saveAs',
            'favorite',
            'tags',
            'similar',
            'panel:demo',
            'info',
            'delete',
        ])
        const video = setup(asset({ kind: 'video' }))
        expect(video.actions.menuItems.value.map((item) => item.key)).toEqual([
            'saveAs',
            'favorite',
            'tags',
            'panel:demo',
            'info',
            'delete',
        ])
        const trash = setup(asset(), true)
        expect(trash.actions.menuItems.value.map((item) => item.key)).toEqual(['restore', 'copy'])
    })

    it('菜单选择切换抽屉与触发动作', () => {
        const ctx = setup(asset())
        ctx.actions.onMenuSelect('tags')
        expect(ctx.tagOpen.value).toBe(true)
        expect(ctx.infoOpen.value).toBe(false)
        expect(ctx.similarOpen.value).toBe(false)
        ctx.actions.onMenuSelect('similar')
        expect(ctx.similarOpen.value).toBe(true)
        expect(ctx.tagOpen.value).toBe(false)
        ctx.actions.onMenuSelect('favorite')
        expect(ctx.onFavorite).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }))
        ctx.actions.onMenuSelect('edit')
        expect(ctx.openEditor).toHaveBeenCalled()
        ctx.actions.onMenuSelect('saveAs')
        expect(ctx.openSaveAs).toHaveBeenCalled()
        ctx.actions.onMenuSelect('delete')
        expect(ctx.onRemove).toHaveBeenCalled()
    })

    it('跳序号把越界输入夹到列表范围', () => {
        const ctx = setup(asset())
        ctx.actions.openJump()
        expect(ctx.actions.jumpOpen.value).toBe(true)
        expect(ctx.actions.jumpValue.value).toBe('3')
        ctx.actions.jumpValue.value = '99'
        ctx.actions.confirmJump()
        expect(ctx.jumpTo).toHaveBeenCalledWith(9)
        ctx.actions.jumpOpen.value = true
        ctx.actions.jumpValue.value = 'abc'
        ctx.actions.confirmJump()
        expect(ctx.jumpTo).toHaveBeenCalledTimes(1)
        expect(ctx.actions.jumpOpen.value).toBe(false)
    })

    it('AI 打标成功推进计数并通知宿主刷新标签', async () => {
        const ctx = setup(asset())
        await ctx.actions.runAiTag()
        expect(ctx.actions.aiTagging.value).toBe(false)
        expect(ctx.actions.notice.value?.ok).toBe(true)
        expect(ctx.onTagsChanged).toHaveBeenCalledTimes(1)
    })

    it('回收站恢复与舞台空白关闭', () => {
        const ctx = setup(asset(), true)
        ctx.actions.restoreCurrent()
        expect(ctx.onRestore).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }))
        const target = document.createElement('div')
        const event = new MouseEvent('click')
        Object.defineProperty(event, 'target', { value: target })
        Object.defineProperty(event, 'currentTarget', { value: target })
        ctx.actions.onStageClick(event)
        expect(ctx.requestClose).toHaveBeenCalledTimes(1)
        ctx.actions.disposeActions()
    })
})
