/**
 * 页面级键位作用域栈。
 *
 * 多个视图或浮层同时绑定 window keydown 时，只有最上层的作用域应当响应 Esc；
 * 其余按键从顶层向下传递，先消费的处理器终止事件。作用域随页面挂载入栈、
 * 随卸载或失焦出栈，避免隐藏页面继续抢快捷键。
 */

import { defineStore } from './store'

/** 键位处理器：返回 true 表示事件已被消费，不再向下传递。 */
export type KeymapScopeHandler = (event: KeyboardEvent) => boolean

/** 栈内的一条作用域记录。 */
interface KeymapScopeEntry {
    /** 自增序号，用于精确移除自己 */
    readonly id: number
    /** 事件处理器 */
    readonly handler: KeymapScopeHandler
}

/**
 * 键位作用域栈。
 *
 * 纯逻辑实现，不依赖 DOM，便于单测；界面侧由 {@link registerKeymapScope} 接上 window。
 */
export class KeymapScopeStack {
    /** 从底到顶的作用域列表。 */
    private readonly entries: KeymapScopeEntry[] = []

    /** 当前作用域数量。 */
    get size(): number {
        return this.entries.length
    }

    /**
     * 压入一个作用域。
     *
     * @param handler 键位处理器
     * @returns 幂等的清理函数；调用后该作用域出栈
     */
    push(handler: KeymapScopeHandler): () => void {
        const entry: KeymapScopeEntry = { id: ++KeymapScopeStack.sequence, handler }
        this.entries.push(entry)
        let active = true
        return () => {
            if (!active) {
                return
            }
            active = false
            const index = this.entries.findIndex((item) => item.id === entry.id)
            if (index >= 0) {
                this.entries.splice(index, 1)
            }
        }
    }

    /**
     * 弹出栈顶作用域。
     *
     * @returns 被弹出的处理器；栈为空时为 null
     */
    pop(): KeymapScopeHandler | null {
        const entry = this.entries.pop()
        return entry?.handler ?? null
    }

    /**
     * 分发一次键盘事件。
     *
     * Esc 只交给最上层：即使它不处理，也不再向下传递，避免一次 Esc 同时关闭多层浮层。
     * 其它按键从顶层向下冒泡，任一处理器返回 true 即终止。
     *
     * @param event 键盘事件
     * @returns 是否被某个作用域消费
     */
    dispatch(event: KeyboardEvent): boolean {
        const count = this.entries.length
        if (count === 0) {
            return false
        }
        if (event.key === 'Escape') {
            return this.entries[count - 1]!.handler(event) === true
        }
        for (let index = count - 1; index >= 0; index -= 1) {
            if (this.entries[index]!.handler(event) === true) {
                return true
            }
        }
        return false
    }

    /** 清空全部作用域，主要供测试与热更新收尾使用。 */
    clear(): void {
        this.entries.length = 0
    }

    /** 自增序号。 */
    private static sequence = 0
}

/** 页面共享的默认栈。 */
const keymapScopeStore = defineStore(
    'keymap.scope',
    () => ({
        /** 从底到顶的默认作用域栈。 */
        stack: new KeymapScopeStack(),
    }),
    {
        reset: (state) => {
            state.stack.clear()
        },
    },
)
const defaultStack = keymapScopeStore.stack

/** 默认栈是否已经挂上 window 监听。 */
let listening = false

/**
 * 默认栈的 window 监听入口。
 *
 * @param event 键盘事件
 * @returns 无
 */
function handleWindowKeydown(event: KeyboardEvent): void {
    defaultStack.dispatch(event)
}

/**
 * 注册一个页面级键位作用域。
 *
 * 第一次注册时挂上唯一的 window keydown 监听，最后一个作用域释放时解绑。
 * 传入的处理器返回 true 表示已消费事件；Esc 只会交给最后注册的作用域。
 *
 * @param handler 键位处理器
 * @returns 幂等的清理函数；调用后该作用域出栈
 */
export function registerKeymapScope(handler: KeymapScopeHandler): () => void {
    const release = defaultStack.push(handler)
    if (!listening && typeof window !== 'undefined') {
        window.addEventListener('keydown', handleWindowKeydown)
        listening = true
    }
    let active = true
    return () => {
        if (!active) {
            return
        }
        active = false
        release()
        if (listening && defaultStack.size === 0 && typeof window !== 'undefined') {
            window.removeEventListener('keydown', handleWindowKeydown)
            listening = false
        }
    }
}
