/**
 * 资产集合的键盘导航。
 *
 * 方向键 / Home / End / PageUp / PageDown 在虚拟化网格中移动焦点，Shift 连选，
 * Ctrl/Cmd+A 全选、Esc 取消、Enter 打开、Space 切换选择、Delete 删除、菜单键开右键菜单。
 */
import { ref } from 'vue'
import type { AssetSummary } from '../../contracts'
import { nextExplorerIndex, type ExplorerNavigationKey } from './explorer-keys'
import { extendSelectionRange } from '../selection-range'

/** 键盘组合式输入。 */
export interface AssetKeyboardOptions {
    /** 当前资产列表。 */
    readonly items: () => AssetSummary[]
    /** 是否启用内置选择。 */
    readonly selectionEnabled: () => boolean
    /** 是否回收站。 */
    readonly trash: () => boolean
    /** 当前布局列数。 */
    readonly columns: () => number
    /** 视口高度。 */
    readonly viewportHeight: () => number
    /** 行距。 */
    readonly rowStride: () => number
    /** 当前选中集合。 */
    readonly selected: () => ReadonlySet<string>
    /** 全选。 */
    readonly selectAll: (ids: string[]) => void
    /** 替换选择。 */
    readonly setSelection: (ids: string[]) => void
    /** 切换单个瓦片选择。 */
    readonly toggleSelect: (index: number, id: string, event: { shiftKey: boolean }) => void
    /** 打开资产查看器。 */
    readonly onOpen: (index: number) => void
    /** 移入回收站。 */
    readonly onRemove: (asset: AssetSummary) => void
    /** 打开右键菜单。 */
    readonly onContextMenu: (payload: { asset: AssetSummary; x: number; y: number }) => void
    /** 计算键盘右键菜单坐标。 */
    readonly contextMenuPoint: (index: number) => { x: number; y: number }
    /** 把焦点滚进视口。 */
    readonly scrollFocusIntoView: (index: number) => void
}

/** 创建键盘导航组合式。 */
export function useAssetKeyboard(options: AssetKeyboardOptions) {
    /** 键盘焦点下标。 */
    const focusIndex = ref(-1)
    /** Shift 连选的锚点。 */
    let anchorIndex = -1

    /** 记录锚点。 */
    function setAnchor(index: number): void {
        anchorIndex = index
    }

    /** 设置键盘焦点。 */
    function setFocus(index: number): void {
        focusIndex.value = index
    }

    /**
     * 键盘导航：方向键、Home/End、PageUp/PageDown、Shift 连选、Ctrl+A、Enter/Space/Delete。
     *
     * @param event 键盘事件
     * @returns 无
     */
    function onKeydown(event: KeyboardEvent): void {
        if (!options.selectionEnabled()) {
            return
        }
        const target = event.target
        if (target instanceof HTMLElement && target.closest('input, textarea, select')) {
            return
        }
        const items = options.items()
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') {
            event.preventDefault()
            options.selectAll(items.map((item) => item.id))
            return
        }
        if (event.key === 'Escape') {
            options.setSelection([])
            return
        }
        if (items.length === 0) {
            return
        }
        const current = focusIndex.value < 0 ? 0 : focusIndex.value
        const item = items[current]
        if (event.key === 'Enter') {
            event.preventDefault()
            options.onOpen(current)
            return
        }
        if (event.key === ' ') {
            event.preventDefault()
            if (item) {
                options.toggleSelect(current, item.id, { shiftKey: false })
                anchorIndex = current
            }
            return
        }
        if (event.key === 'Delete') {
            if (item && !options.trash()) {
                event.preventDefault()
                options.onRemove(item)
            }
            return
        }
        if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
            event.preventDefault()
            if (item) {
                focusIndex.value = current
                options.onContextMenu({
                    asset: item,
                    ...options.contextMenuPoint(current),
                })
            }
            return
        }
        const navKeys: ExplorerNavigationKey[] = [
            'ArrowLeft',
            'ArrowRight',
            'ArrowUp',
            'ArrowDown',
            'Home',
            'End',
            'PageUp',
            'PageDown',
        ]
        if (!navKeys.includes(event.key as ExplorerNavigationKey)) {
            return
        }
        event.preventDefault()
        const pageRows = Math.max(1, Math.floor(options.viewportHeight() / options.rowStride()))
        const next = nextExplorerIndex({
            current,
            count: items.length,
            columns: options.columns(),
            pageRows,
            key: event.key as ExplorerNavigationKey,
        })
        if (next === null) {
            return
        }
        focusIndex.value = next
        const nextItem = items[next]
        if (event.shiftKey) {
            const anchor = anchorIndex < 0 ? current : anchorIndex
            options.setSelection([
                ...extendSelectionRange(
                    items.map((entry) => entry.id),
                    anchor,
                    next,
                    options.selected(),
                ),
            ])
        } else if (nextItem) {
            options.setSelection([nextItem.id])
            anchorIndex = next
        }
        options.scrollFocusIntoView(next)
    }

    return { focusIndex, setFocus, setAnchor, onKeydown }
}
