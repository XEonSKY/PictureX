import { describe, expect, it, vi } from 'vitest'
import type { AssetSummary } from '../../../../src/renderer/contracts'
import { useAssetKeyboard } from '../../../../src/renderer/util/asset-grid/use-asset-keyboard.ts'

/** 构造测试资产。 */
function asset(id: string): AssetSummary {
    return { id, albumId: 'album', seq: 1 } as AssetSummary
}

/** 构造键盘事件。 */
function keyEvent(key: string, options: KeyboardEventInit = {}): KeyboardEvent {
    return new KeyboardEvent('keydown', { key, cancelable: true, ...options })
}

describe('useAssetKeyboard', () => {
    it('方向键移动焦点并单选，Home 回到首项', () => {
        const items = [asset('a'), asset('b'), asset('c')]
        const setSelection = vi.fn()
        const scrollFocusIntoView = vi.fn()
        const keyboard = useAssetKeyboard({
            items: () => items,
            selectionEnabled: () => true,
            trash: () => false,
            columns: () => 2,
            viewportHeight: () => 400,
            rowStride: () => 100,
            selected: () => new Set<string>(),
            selectAll: vi.fn(),
            setSelection,
            toggleSelect: vi.fn(),
            onOpen: vi.fn(),
            onRemove: vi.fn(),
            onContextMenu: vi.fn(),
            contextMenuPoint: () => ({ x: 0, y: 0 }),
            scrollFocusIntoView,
        })
        const right = keyEvent('ArrowRight')
        keyboard.onKeydown(right)
        expect(right.defaultPrevented).toBe(true)
        expect(keyboard.focusIndex.value).toBe(1)
        expect(setSelection).toHaveBeenLastCalledWith(['b'])
        expect(scrollFocusIntoView).toHaveBeenLastCalledWith(1)

        keyboard.onKeydown(keyEvent('Home'))
        expect(keyboard.focusIndex.value).toBe(0)
        expect(setSelection).toHaveBeenLastCalledWith(['a'])
    })

    it('Shift 连选从锚点扩展到目标', () => {
        const items = [asset('a'), asset('b'), asset('c'), asset('d')]
        const setSelection = vi.fn()
        const keyboard = useAssetKeyboard({
            items: () => items,
            selectionEnabled: () => true,
            trash: () => false,
            columns: () => 2,
            viewportHeight: () => 400,
            rowStride: () => 100,
            selected: () => new Set<string>(),
            selectAll: vi.fn(),
            setSelection,
            toggleSelect: vi.fn(),
            onOpen: vi.fn(),
            onRemove: vi.fn(),
            onContextMenu: vi.fn(),
            contextMenuPoint: () => ({ x: 0, y: 0 }),
            scrollFocusIntoView: vi.fn(),
        })
        keyboard.onKeydown(keyEvent('ArrowRight'))
        keyboard.onKeydown(keyEvent('ArrowDown', { shiftKey: true }))
        expect(keyboard.focusIndex.value).toBe(3)
        expect(setSelection).toHaveBeenLastCalledWith(['b', 'c', 'd'])
    })

    it('Ctrl+A 全选、Esc 清空、Enter 打开、Space 切换、Delete 删除', () => {
        const items = [asset('a'), asset('b')]
        const selectAll = vi.fn()
        const setSelection = vi.fn()
        const toggleSelect = vi.fn()
        const onOpen = vi.fn()
        const onRemove = vi.fn()
        const keyboard = useAssetKeyboard({
            items: () => items,
            selectionEnabled: () => true,
            trash: () => false,
            columns: () => 1,
            viewportHeight: () => 400,
            rowStride: () => 100,
            selected: () => new Set<string>(),
            selectAll,
            setSelection,
            toggleSelect,
            onOpen,
            onRemove,
            onContextMenu: vi.fn(),
            contextMenuPoint: () => ({ x: 0, y: 0 }),
            scrollFocusIntoView: vi.fn(),
        })
        keyboard.onKeydown(keyEvent('a', { ctrlKey: true }))
        expect(selectAll).toHaveBeenCalledWith(['a', 'b'])
        keyboard.onKeydown(keyEvent('Escape'))
        expect(setSelection).toHaveBeenCalledWith([])
        keyboard.onKeydown(keyEvent('Enter'))
        expect(onOpen).toHaveBeenCalledWith(0)
        keyboard.onKeydown(keyEvent(' '))
        expect(toggleSelect).toHaveBeenCalledWith(0, 'a', { shiftKey: false })
        keyboard.onKeydown(keyEvent('Delete'))
        expect(onRemove).toHaveBeenCalledWith(items[0])
    })

    it('菜单键打开右键菜单；输入框内与回收站删除不拦截', () => {
        const items = [asset('a')]
        const onContextMenu = vi.fn()
        const onRemove = vi.fn()
        const keyboard = useAssetKeyboard({
            items: () => items,
            selectionEnabled: () => true,
            trash: () => true,
            columns: () => 1,
            viewportHeight: () => 400,
            rowStride: () => 100,
            selected: () => new Set<string>(),
            selectAll: vi.fn(),
            setSelection: vi.fn(),
            toggleSelect: vi.fn(),
            onOpen: vi.fn(),
            onRemove,
            onContextMenu,
            contextMenuPoint: () => ({ x: 12, y: 34 }),
            scrollFocusIntoView: vi.fn(),
        })
        keyboard.onKeydown(keyEvent('ContextMenu'))
        expect(onContextMenu).toHaveBeenCalledWith({
            asset: items[0],
            x: 12,
            y: 34,
        })
        keyboard.onKeydown(keyEvent('Delete'))
        expect(onRemove).not.toHaveBeenCalled()

        const input = document.createElement('input')
        const event = keyEvent('ArrowRight')
        Object.defineProperty(event, 'target', { value: input })
        keyboard.onKeydown(event)
        expect(event.defaultPrevented).toBe(false)
    })

    it('禁用选择时键盘导航完全忽略', () => {
        const onOpen = vi.fn()
        const keyboard = useAssetKeyboard({
            items: () => [asset('a')],
            selectionEnabled: () => false,
            trash: () => false,
            columns: () => 1,
            viewportHeight: () => 400,
            rowStride: () => 100,
            selected: () => new Set<string>(),
            selectAll: vi.fn(),
            setSelection: vi.fn(),
            toggleSelect: vi.fn(),
            onOpen,
            onRemove: vi.fn(),
            onContextMenu: vi.fn(),
            contextMenuPoint: () => ({ x: 0, y: 0 }),
            scrollFocusIntoView: vi.fn(),
        })
        keyboard.onKeydown(keyEvent('Enter'))
        expect(onOpen).not.toHaveBeenCalled()
    })
})
