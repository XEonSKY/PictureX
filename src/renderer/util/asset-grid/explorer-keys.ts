/**
 * 文件资源管理器风格的键盘导航。
 *
 * 只负责「从当前焦点算出下一个焦点」，选中语义由调用方决定；
 * 网格列数变化或列表单列都能复用同一份规则。
 */

/** 支持的导航按键。 */
export type ExplorerNavigationKey =
    'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown' | 'Home' | 'End' | 'PageUp' | 'PageDown'

/** 键盘导航输入。 */
export interface ExplorerNavigationInput {
    /** 当前焦点下标；-1 表示尚未聚焦 */
    readonly current: number
    /** 已加载条目总数 */
    readonly count: number
    /** 当前布局的列数 */
    readonly columns: number
    /** 一屏可容纳的行数（PageUp/PageDown 使用） */
    readonly pageRows: number
    /** 导航按键 */
    readonly key: ExplorerNavigationKey
}

/**
 * 计算资源管理器风格的下一个焦点下标。
 *
 * 左右键在同一行内移动，上下键按列步进；Home/End 跳到首尾，
 * PageUp/PageDown 按整屏行数移动并夹在范围内。无法移动时返回 null。
 *
 * @param input 当前焦点、列表规模、列数与按键
 * @returns 下一个下标；不应移动时为 null
 */
export function nextExplorerIndex(input: ExplorerNavigationInput): number | null {
    const count = Math.max(0, Math.floor(input.count))
    if (count === 0) {
        return null
    }
    const columns = Math.max(1, Math.floor(input.columns))
    const current = input.current < 0 ? 0 : Math.min(count - 1, Math.floor(input.current))
    const row = Math.floor(current / columns)
    const column = current % columns
    const pageRows = Math.max(1, Math.floor(input.pageRows))
    switch (input.key) {
        case 'ArrowLeft':
            return column > 0 ? current - 1 : null
        case 'ArrowRight':
            return column < columns - 1 && current + 1 < count ? current + 1 : null
        case 'ArrowUp':
            return row > 0 ? current - columns : null
        case 'ArrowDown':
            return current + columns < count ? current + columns : null
        case 'Home':
            return current === 0 ? null : 0
        case 'End':
            return current === count - 1 ? null : count - 1
        case 'PageUp':
            return Math.max(0, current - columns * pageRows)
        case 'PageDown':
            return Math.min(count - 1, current + columns * pageRows)
        default:
            return null
    }
}
