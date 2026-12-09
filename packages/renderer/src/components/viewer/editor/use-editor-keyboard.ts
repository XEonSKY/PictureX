import { onBeforeUnmount, onMounted } from 'vue'
import type { Ref } from 'vue'
import { MAX_BRUSH, MIN_BRUSH } from './use-editor-shared'

/** 键盘快捷键的依赖。 */
export interface EditorKeyboardDeps {
    /** 是否处于编辑模式 */
    open: () => boolean
    /** 是否临时切回查看模式 */
    suspended: () => boolean
    /** 在编辑与查看模式之间切换 */
    requestToggleView: () => void
    /** 请求退出编辑 */
    requestClose: () => void
    /** 直接广播切换事件（查看模式下的 Esc） */
    emitToggleView: () => void
    /** 保存 */
    save: () => Promise<void>
    /** 撤销 */
    undo: () => void
    /** 重做 */
    redo: () => void
    /** 画笔粗细 */
    brushSize: Ref<number>
}

/**
 * 注册编辑器键盘快捷键。
 *
 * @param deps 快捷键依赖
 * @returns 无
 */
export function useEditorKeyboard(deps: EditorKeyboardDeps): void {
    /**
     * 窗口按键：Esc 退出、Ctrl+Z 撤销、Ctrl+Shift+Z 重做、Ctrl+S 保存、Tab 切换查看、方括号调粗细。
     *
     * @param event 键盘事件
     * @returns 无
     */
    function onKeydown(event: KeyboardEvent): void {
        if (!deps.open()) {
            return
        }
        if (event.key === 'Tab') {
            event.preventDefault()
            // 查看器的普通按键监听挂在 window 冒泡阶段，这里必须截断，避免同一次按键被两边处理。
            event.stopPropagation()
            deps.requestToggleView()
            return
        }
        if (deps.suspended()) {
            if (event.key === 'Escape') {
                event.preventDefault()
                event.stopPropagation()
                deps.emitToggleView()
            }
            return
        }
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') {
            event.preventDefault()
            event.stopPropagation()
            if (event.shiftKey) {
                deps.redo()
            } else {
                deps.undo()
            }
            return
        }
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
            event.preventDefault()
            event.stopPropagation()
            void deps.save()
            return
        }
        if (event.ctrlKey || event.metaKey || event.altKey) {
            return
        }
        if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            deps.requestClose()
            return
        }
        if (event.key === '[') {
            deps.brushSize.value = Math.max(MIN_BRUSH, deps.brushSize.value - 2)
        } else if (event.key === ']') {
            deps.brushSize.value = Math.min(MAX_BRUSH, deps.brushSize.value + 2)
        }
    }

    onMounted(() => {
        window.addEventListener('keydown', onKeydown, true)
    })

    onBeforeUnmount(() => {
        window.removeEventListener('keydown', onKeydown, true)
    })
}
