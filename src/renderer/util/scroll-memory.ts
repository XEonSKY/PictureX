import { onActivated, onBeforeUnmount, onMounted } from 'vue'
import { defineStore } from './store'

/**
 * 滚动位置记忆。
 *
 * 子视图切换（返回列表、切换来源）时，滚动容器往往会被重建或重新挂载；
 * 这里按业务键记录 scrollTop，等新内容渲染出来后再写回，避免用户「翻到第 8 页点进作者页，
 * 返回却回到顶部」。
 *
 * 只保存数字，不持有 DOM 引用：键由调用方给出（页面 + 对象 + 来源），
 * 容器在恢复时现取，缓存中的节点被销毁也不会泄漏。
 */

/** 可恢复滚动位置的容器：只依赖标准 scrollTop 相关的三个字段。 */
interface ScrollTarget {
    /** 当前滚动位置 */
    scrollTop: number
    /** 内容总高度 */
    scrollHeight?: number
    /** 视口高度 */
    clientHeight?: number
}

/** 记忆表容量：只保留最近使用的若干条，避免长会话里无限增长。 */
const maxEntries = 200

/** 滚动位置记忆 store：按键记录的 LRU 表，插入顺序即最近使用顺序。 */
const scrollMemoryStore = defineStore(
    'scroll.memory',
    () => ({
        /** 按键记录的滚动位置。 */
        positions: new Map<string, number>(),
    }),
    {
        reset: (state) => {
            state.positions.clear()
        },
    },
)
const positions = scrollMemoryStore.positions

/**
 * 记录滚动位置。
 *
 * 位置为 0 时直接删除该键：默认值就是 0，保留只会挤掉真正有用的记录。
 *
 * @param key 业务键
 * @param top 当前 scrollTop
 * @returns 无
 */
export function rememberScroll(key: string, top: number): void {
    if (key === '' || !Number.isFinite(top) || top < 0) {
        return
    }
    const value = Math.floor(top)
    if (positions.has(key)) {
        positions.delete(key)
    }
    if (value === 0) {
        return
    }
    positions.set(key, value)
    while (positions.size > maxEntries) {
        const oldest = positions.keys().next().value
        if (oldest === undefined) {
            break
        }
        positions.delete(oldest)
    }
}

/**
 * 读取滚动位置。
 *
 * @param key 业务键
 * @returns 记录的位置；没有记录时为 0
 */
export function recallScroll(key: string): number {
    return positions.get(key) ?? 0
}

/**
 * 丢弃一个键的滚动位置。
 *
 * @param key 业务键
 * @returns 无
 */
export function forgetScroll(key: string): void {
    positions.delete(key)
}

/**
 * 清空全部滚动位置（测试与退出登录等整页重置时使用）。
 *
 * @returns 无
 */
export function clearScrollMemory(): void {
    positions.clear()
}

/** 滚动位置记忆的参数。 */
export interface ScrollMemoryOptions {
    /** 当前业务键：每次读写都重新取值，切换对象后无需重建句柄 */
    key: () => string
    /** 当前滚动容器：节点可能晚于调用出现，因此用函数延迟取 */
    scroller: () => ScrollTarget | null
    /** 恢复时最多重试的帧数，默认 12 帧 */
    frames?: number
}

/** 滚动位置记忆句柄。 */
export interface ScrollMemoryHandle {
    /** 记录当前滚动位置 */
    save: () => void
    /** 把记录的位置写回容器；内容还没撑开时按帧重试 */
    restore: () => void
    /** 丢弃当前键的记录 */
    forget: () => void
}

/**
 * 安排一次下一帧回调；没有 requestAnimationFrame 的环境（测试）退回定时器。
 *
 * @param task 回调
 * @returns 取消函数
 */
function scheduleNextFrame(task: () => void): () => void {
    if (typeof requestAnimationFrame === 'function') {
        const id = requestAnimationFrame(task)
        return () => {
            cancelAnimationFrame(id)
        }
    }
    const id = setTimeout(task, 16)
    return () => {
        clearTimeout(id)
    }
}

/**
 * 创建滚动位置记忆句柄（不含组件生命周期）。
 *
 * @param options 业务键与滚动容器
 * @returns 记忆句柄
 */
export function createScrollMemory(options: ScrollMemoryOptions): ScrollMemoryHandle {
    const frames = Math.max(0, options.frames ?? 12)
    /** 进行中的分帧恢复取消函数；销毁/重新恢复时撤销，避免组件卸载后继续回调。 */
    let cancelPending: (() => void) | null = null

    /** 取消仍在等待的恢复帧。 */
    function cancelRestore(): void {
        cancelPending?.()
        cancelPending = null
    }

    /**
     * 记录当前滚动位置。
     *
     * @returns 无
     */
    function save(): void {
        cancelRestore()
        const node = options.scroller()
        if (node) {
            rememberScroll(options.key(), node.scrollTop)
        }
    }

    /**
     * 恢复记录的位置。
     *
     * 先同步写一次：KeepAlive 恢复时内容通常已在 DOM 里，一次就够；
     * 若容器还没撑到目标高度（追加页仍在渲染），再按帧重试，避免把位置钳在中间。
     *
     * @returns 无
     */
    function restore(): void {
        cancelRestore()
        const target = recallScroll(options.key())
        if (target <= 0) {
            return
        }
        let remaining = frames
        const attempt = (): void => {
            cancelPending = null
            const node = options.scroller()
            if (!node) {
                return
            }
            node.scrollTop = target
            if (Math.abs(node.scrollTop - target) <= 1 || remaining <= 0) {
                return
            }
            remaining -= 1
            cancelPending = scheduleNextFrame(attempt)
        }
        attempt()
    }

    /**
     * 丢弃当前键的记录。
     *
     * @returns 无
     */
    function forget(): void {
        cancelRestore()
        forgetScroll(options.key())
    }

    return { save, restore, forget }
}

/**
 * 在组件里使用滚动位置记忆：挂载/激活时恢复，卸载前记录。
 *
 * 不在失活时记录：KeepAlive 把 DOM 移进脱离文档的容器后，scrollTop 会读成 0，
 * 那一下会把真正的位置覆盖掉。位置由滚动事件持续记录，失活本身不需要再写一次。
 *
 * @param options 业务键与滚动容器
 * @returns 记忆句柄；绑定滚动事件时复用其中的 save
 */
export function useScrollMemory(options: ScrollMemoryOptions): ScrollMemoryHandle {
    const handle = createScrollMemory(options)
    onMounted(() => handle.restore())
    onActivated(() => handle.restore())
    onBeforeUnmount(() => handle.save())
    return handle
}
