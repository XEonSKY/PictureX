// @vitest-environment happy-dom
import { ref } from 'vue'
import { describe, expect, it, vi } from 'vitest'
import type { AssetSummary } from '../../../../src/renderer/contracts'
import { useViewerEdit } from '../../../../src/renderer/util/viewer/use-viewer-edit.ts'

/**
 * 造一张最小可用的图片资产。
 *
 * @param overrides 需要覆盖的字段
 * @returns 资产摘要
 */
function asset(overrides: Partial<AssetSummary> = {}): AssetSummary {
    return {
        id: 'a',
        albumId: 'aaaaaaaaaaaa',
        seq: 1,
        filename: 'photo.png',
        kind: 'image',
        width: 100,
        height: 100,
        size: 1,
        takenAt: null,
        addedAt: 1767225600000,
        favorite: false,
        thumbUrl: null,
        thumbUrls: null,
        previewUrl: '/preview/a',
        originalUrl: '/original/a',
        ...overrides,
    }
}

/**
 * 造一份编辑依赖与全部动作桩。
 *
 * @param initial 初始资产
 * @returns 组合式状态、输入状态与动作桩
 */
function setup(initial: AssetSummary | null = asset()) {
    const current = ref<AssetSummary | null>(initial)
    const trash = ref(false)
    const rotation = ref(90)
    const displayUrl = ref<string | null>('/original/a')
    const editorRef = ref<{ save: () => Promise<void> } | null>({
        save: vi.fn(async () => undefined),
    })
    const calls = {
        closePanels: vi.fn(),
        closeViewer: vi.fn(),
        goToIndex: vi.fn(),
        showNotice: vi.fn(),
        showImage: vi.fn(async () => undefined),
        saveBytes: vi.fn(async () => ({ path: '/saved/photo-edited.png' })),
        saveMediaAs: vi.fn(async () => ({ path: '/saved/photo.png' })),
    }
    const state = useViewerEdit({
        current: current as never,
        trash,
        rotation: () => rotation.value,
        editorRef,
        itemCount: () => 3,
        displayUrl,
        ...calls,
    })
    return { state, current, trash, rotation, displayUrl, editorRef, calls }
}

describe('useViewerEdit', () => {
    it('进入编辑前面板收起，旋转沿用查看器朝向', () => {
        const { state, calls, trash } = setup()
        state.openEditor()
        expect(calls.closePanels).toHaveBeenCalled()
        expect(state.editorOpen.value).toBe(true)
        expect(state.editing.value).toBe(true)
        expect(state.editorRotation.value).toBe(90)

        state.toggleEditorSuspended()
        expect(state.editing.value).toBe(false)
        expect(state.editorOpen.value).toBe(true)

        trash.value = true
        state.closeEditorSession()
        state.openEditor()
        expect(state.editorOpen.value).toBe(false)
    })

    it('不提供预览与视频资产不能进入编辑', () => {
        const noPreview = setup(asset({ previewUrl: null, originalUrl: null }))
        noPreview.state.openEditor()
        expect(noPreview.state.editorOpen.value).toBe(false)

        const video = setup(asset({ kind: 'video' }))
        video.state.openEditor()
        expect(video.state.editorOpen.value).toBe(false)
    })

    it('有未保存编辑时先弹确认，放弃后继续原导航', () => {
        const { state, calls } = setup()
        state.openEditor()
        state.onEditorDirty(true)
        state.requestNavigate(2)
        expect(calls.goToIndex).not.toHaveBeenCalled()
        expect(state.exitPrompt.value).toEqual({ action: 'index', index: 2 })

        state.promptBack()
        expect(state.exitPrompt.value).toBeNull()
        state.requestNavigate(2)
        state.promptDiscard()
        expect(calls.goToIndex).toHaveBeenCalledWith(2)
        expect(state.editorOpen.value).toBe(false)
    })

    it('没有未保存编辑时直接导航；越界忽略', () => {
        const { state, calls } = setup()
        state.requestNavigate(1)
        expect(calls.goToIndex).toHaveBeenCalledWith(1)
        state.requestNavigate(3)
        state.requestNavigate(-1)
        expect(calls.goToIndex).toHaveBeenCalledTimes(1)
    })

    it('关闭查看器与保存后继续挂起导航', async () => {
        const { state, calls, editorRef } = setup()
        state.openEditor()
        state.onEditorDirty(true)
        state.requestClose()
        expect(state.exitPrompt.value).toEqual({ action: 'close' })

        await state.promptSave()
        expect(editorRef.value?.save).toHaveBeenCalled()
        state.finishSaved()
        expect(calls.closeViewer).toHaveBeenCalled()
    })

    it('导出后进入保存方式面板，编辑结果优先上屏', () => {
        const { state } = setup()
        state.openEditor()
        state.onEditorExport({
            blob: new Blob(['x'], { type: 'image/png' }),
            width: 20,
            height: 10,
            format: 'png',
        })
        expect(state.editorOpen.value).toBe(false)
        expect(state.saveConfirmOpen.value).toBe(true)
        expect(state.editedBlob.value).not.toBeNull()
        expect(state.imageSource.value).toMatch(/^blob:/)
    })

    it('另存为优先写编辑结果，没有结果时复制原文件', async () => {
        const first = setup()
        first.state.openEditor()
        first.state.onEditorExport({
            blob: new Blob(['x'], { type: 'image/png' }),
            width: 20,
            height: 10,
            format: 'png',
        })
        await first.state.saveToPath()
        expect(first.calls.saveBytes).toHaveBeenCalledWith(
            expect.objectContaining({ suggestedName: 'photo-edited.png' }),
        )
        expect(first.calls.saveMediaAs).not.toHaveBeenCalled()
        expect(first.state.saveAsOpen.value).toBe(false)

        const second = setup()
        second.state.openSaveAs()
        await second.state.saveToPath()
        expect(second.calls.saveMediaAs).toHaveBeenCalledWith(
            expect.objectContaining({ suggestedName: 'photo.png' }),
        )
        expect(second.calls.showNotice).toHaveBeenCalled()
    })

    it('写入失败时保留面板并提示', async () => {
        const { state, calls } = setup()
        calls.saveBytes.mockRejectedValueOnce(new Error('disk full'))
        state.openSaveAs()
        state.editedBlob.value = new Blob(['x'], { type: 'image/png' })
        await state.saveToPath()
        expect(state.savingEdit.value).toBe(false)
        expect(calls.showNotice).toHaveBeenCalledWith(expect.stringContaining('disk full'), false)
    })
})
