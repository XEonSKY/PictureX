// @vitest-environment happy-dom
import { computed, ref } from 'vue'
import { describe, expect, it, vi } from 'vitest'
import type { AssetSummary, KeybindingOverrides } from '../../../../src/renderer/contracts'
import { useViewerKeyboard } from '../../../../src/renderer/util/viewer/use-viewer-keyboard.ts'

/**
 * 造一张最小可用的图片资产。
 *
 * @param id 资产 ID
 * @param kind 资产类型
 * @returns 资产摘要
 */
function asset(id: string, kind: 'image' | 'video' = 'image'): AssetSummary {
    return {
        id,
        albumId: 'aaaaaaaaaaaa',
        seq: 1,
        filename: id + '.jpg',
        kind,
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

/**
 * 造一个带默认动作记录的键盘路由。
 *
 * @returns 路由、状态与动作记录
 */
function setup() {
    const items = ref([asset('a'), asset('b')])
    const index = ref(0)
    const state = {
        editing: ref(false),
        helpOpen: ref(false),
        isVideo: ref(false),
        videoPlayer: ref<{ handleKey: (event: KeyboardEvent) => boolean } | null>(null),
        hotzone: ref<{ handleKey: (event: KeyboardEvent) => boolean } | null>(null),
        compareAsset: ref<AssetSummary | null>(null),
        contextMenu: ref<{ x: number; y: number } | null>(null),
    }
    const calls = {
        step: vi.fn(),
        remove: vi.fn(),
        openJump: vi.fn(),
        close: vi.fn(),
        zoomIn: vi.fn(),
        zoomOut: vi.fn(),
        resetZoom: vi.fn(),
        actualSize: vi.fn(),
        fill: vi.fn(),
        rotate: vi.fn(),
        fullscreen: vi.fn(),
        toggleInfo: vi.fn(),
        toggleFirst: vi.fn(),
        openEditor: vi.fn(),
        closePanels: vi.fn(),
    }
    const keyboard = useViewerKeyboard({
        ...state,
        items,
        index,
        scale: ref(1),
        panelOpen: computed(() => state.contextMenu.value !== null),
        overrides: () => ({}) as KeybindingOverrides,
        handlers: {
            openJump: calls.openJump,
            closePanels: calls.closePanels,
            requestClose: calls.close,
            step: calls.step,
            zoomIn: calls.zoomIn,
            zoomOut: calls.zoomOut,
            resetZoom: calls.resetZoom,
            actualSize: calls.actualSize,
            fill: calls.fill,
            rotate: calls.rotate,
            toggleFullscreen: calls.fullscreen,
            toggleInfo: calls.toggleInfo,
            toggleFirstPanel: calls.toggleFirst,
            openEditor: calls.openEditor,
            remove: calls.remove,
        },
    })
    return { ...state, items, index, keyboard, calls }
}

describe('useViewerKeyboard', () => {
    it('左右方向键翻页，输入框内不响应', () => {
        const { keyboard, calls } = setup()
        keyboard.onKeydown(new KeyboardEvent('keydown', { key: 'ArrowRight' }))
        keyboard.onKeydown(new KeyboardEvent('keydown', { key: 'ArrowLeft' }))
        expect(calls.step.mock.calls).toEqual([[1], [-1]])

        const input = document.createElement('input')
        const event = new KeyboardEvent('keydown', { key: 'ArrowRight' })
        Object.defineProperty(event, 'target', { value: input })
        keyboard.onKeydown(event)
        expect(calls.step).toHaveBeenCalledTimes(2)
    })

    it('问号打开帮助后屏蔽下层翻页，Esc 只收帮助', () => {
        const { keyboard, calls, helpOpen } = setup()
        keyboard.onKeydown(new KeyboardEvent('keydown', { key: '?' }))
        expect(helpOpen.value).toBe(true)
        expect(calls.step).not.toHaveBeenCalled()
        keyboard.onKeydown(new KeyboardEvent('keydown', { key: 'ArrowRight' }))
        expect(calls.step).not.toHaveBeenCalled()
        keyboard.onKeydown(new KeyboardEvent('keydown', { key: 'Escape' }))
        expect(helpOpen.value).toBe(false)
    })

    it('视频播放器与热区消费的按键不再下发', () => {
        const { keyboard, calls, videoPlayer, isVideo } = setup()
        isVideo.value = true
        videoPlayer.value = { handleKey: (event) => event.key === 'f' }
        const consumed = new KeyboardEvent('keydown', { key: 'f', cancelable: true })
        keyboard.onKeydown(consumed)
        expect(consumed.defaultPrevented).toBe(true)
        expect(calls.fullscreen).not.toHaveBeenCalled()
    })

    it('按住反斜杠临时对比相邻图片，松开即清除', () => {
        const { keyboard, compareAsset, items } = setup()
        items.value = [asset('a'), asset('c'), asset('b', 'video')]
        keyboard.onKeydown(new KeyboardEvent('keydown', { key: '\\' }))
        expect(compareAsset.value?.id).toBe('c')
        keyboard.onKeyup(new KeyboardEvent('keyup', { key: '\\' }))
        expect(compareAsset.value).toBeNull()
    })

    it('Delete 交给宿主删除当前资产，Ctrl+G 打开跳转', () => {
        const { keyboard, calls } = setup()
        keyboard.onKeydown(new KeyboardEvent('keydown', { key: 'Delete' }))
        expect(calls.remove).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }))
        keyboard.onKeydown(new KeyboardEvent('keydown', { key: 'g', ctrlKey: true }))
        expect(calls.openJump).toHaveBeenCalled()
    })

    it('Esc 逐层退出：菜单优先于面板与查看器', () => {
        const { keyboard, calls, contextMenu } = setup()
        contextMenu.value = { x: 0, y: 0 }
        keyboard.onKeydown(new KeyboardEvent('keydown', { key: 'Escape' }))
        expect(contextMenu.value).toBeNull()
        expect(calls.close).not.toHaveBeenCalled()
        keyboard.onKeydown(new KeyboardEvent('keydown', { key: 'Escape' }))
        expect(calls.close).toHaveBeenCalled()
    })
})
