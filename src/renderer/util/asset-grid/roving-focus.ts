import type { Ref } from 'vue'
import { ref, watch } from 'vue'
import { clamp } from 'es-toolkit'
import scrollIntoView from 'scroll-into-view-if-needed'

/**
 * 计算方向键移动后的焦点下标。
 *
 * 网格按「每行列数」上下移动；列表传 1 即可退化成逐行移动。
 * 越界时停留原地（返回 null），让浏览器继续处理其它按键。
 *
 * @param current 当前焦点下标
 * @param key 按键名
 * @param columns 每行列数
 * @param count 条目总数
 * @returns 目标下标；不移动时为 null
 */
export function nextRovingIndex(
    current: number,
    key: string,
    columns: number,
    count: number,
): number | null {
    if (count <= 0) {
        return null
    }
    const step = Math.max(1, Math.floor(columns))
    const last = count - 1
    const at = clamp(current, 0, last)
    switch (key) {
        case 'ArrowLeft':
            return at > 0 ? at - 1 : null
        case 'ArrowRight':
            return at < last ? at + 1 : null
        case 'ArrowUp':
            return at - step >= 0 ? at - step : null
        case 'ArrowDown':
            return at + step <= last ? at + step : null
        case 'Home':
            return at === 0 ? null : 0
        case 'End':
            return at === last ? null : last
        default:
            return null
    }
}

/** 网格键盘导航的输入。 */
export interface RovingFocusOptions {
    /** 当前资产列表 */
    items: () => { id: string }[]
    /** 每行列数 */
    columns: () => number
    /** 打开查看器 */
    onOpen: (index: number) => void
    /** 勾选/取消勾选 */
    onToggle: (index: number, id: string) => void
    /** 全选已加载 */
    onSelectAll: () => void
}

/** 网格键盘导航状态。 */
export interface RovingFocusState {
    /** 当前应当接收 Tab 焦点的条目下标 */
    focusIndex: Ref<number>
    /** 容器上的键盘处理 */
    onKeydown: (event: KeyboardEvent) => void
}

/**
 * 判断按键是否发生在可编辑控件里。
 *
 * @param event 键盘事件
 * @returns 在输入框、下拉或可编辑区域内时为 true
 */
function isEditing(event: KeyboardEvent): boolean {
    const target = event.target
    if (!(target instanceof HTMLElement)) {
        return false
    }
    return (
        target.isContentEditable ||
        ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) ||
        target.closest('.ant-select-dropdown, .ant-modal') !== null
    )
}

/**
 * 网格键盘导航：方向键 / Home / End / 空格 / Enter / Ctrl+A。
 *
 * 只接管 Ctrl+A 与网格移动键；其它按键留给瓦片自身的点击与右键逻辑。
 *
 * @param options 列表、列数与动作回调
 * @returns 焦点状态与键盘处理
 */
export function useRovingFocus(options: RovingFocusOptions): RovingFocusState {
    const focusIndex = ref(0)

    // 换相册、换筛选后条目数变少时把焦点收回最后一个有效条目。
    watch(
        () => options.items().length,
        (count) => {
            if (count === 0) {
                focusIndex.value = 0
                return
            }
            if (focusIndex.value > count - 1) {
                focusIndex.value = count - 1
            }
        },
    )

    /**
     * 把焦点移到目标条目。
     *
     * @param index 目标下标
     * @returns 无
     */
    function focusTile(index: number): void {
        const root = document.querySelector<HTMLElement>('[data-asset-scroller]')
        const tile = root?.querySelector<HTMLElement>(`[data-grid-index="${String(index)}"]`)
        if (tile) {
            tile.focus({ preventScroll: true })
            // 只滚最近的必要容器，避免背后页面跟着位移。
            scrollIntoView(tile, { scrollMode: 'if-needed', block: 'nearest', inline: 'nearest' })
        }
    }

    /**
     * 处理网格里的键盘事件。
     *
     * @param event 键盘事件
     * @returns 无
     */
    function onKeydown(event: KeyboardEvent): void {
        if (isEditing(event)) {
            return
        }
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') {
            event.preventDefault()
            options.onSelectAll()
            return
        }
        if (event.ctrlKey || event.metaKey || event.altKey) {
            return
        }
        const items = options.items()
        const count = items.length
        if (count === 0) {
            return
        }
        if (event.key === ' ' || event.key === 'Enter') {
            const item = items[focusIndex.value]
            if (!item) {
                return
            }
            event.preventDefault()
            if (event.key === 'Enter') {
                options.onOpen(focusIndex.value)
            } else {
                options.onToggle(focusIndex.value, item.id)
            }
            return
        }
        const next = nextRovingIndex(focusIndex.value, event.key, options.columns(), count)
        if (next === null) {
            return
        }
        event.preventDefault()
        focusIndex.value = next
        focusTile(next)
    }

    return { focusIndex, onKeydown }
}
