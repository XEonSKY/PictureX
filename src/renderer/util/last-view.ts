import type { ShellView } from './navigation'

/** 轻量存储接口，便于测试注入。 */
export interface ViewStorage {
    getItem(key: string): string | null
    setItem(key: string, value: string): void
}

/** 上次视图的存储键。 */
const storageKey = 'picturex.lastView'
const fallbackView: ShellView = 'dashboard'

/**
 * 读取上次停留的视图；缺失/非法/存储异常时回到 dashboard。
 *
 * @param storage 存储对象
 * @param isView 视图合法性判断
 * @returns 可用的视图键
 */
export function readLastView(
    storage: ViewStorage,
    isView: (value: string) => value is ShellView,
): ShellView {
    try {
        const value = storage.getItem(storageKey)
        return value !== null && isView(value) ? value : fallbackView
    } catch {
        return fallbackView
    }
}

/**
 * 保存上次停留的视图；非法值或存储异常时忽略，不影响导航。
 *
 * @param storage 存储对象
 * @param view 当前视图键
 * @param isView 视图合法性判断
 * @returns 无
 */
export function saveLastView(
    storage: ViewStorage,
    view: ShellView,
    isView: (value: string) => value is ShellView,
): void {
    if (!isView(view)) return
    try {
        storage.setItem(storageKey, view)
    } catch {
        // 存储不可用（隐私模式/配额满）时只失去会话恢复能力。
    }
}
