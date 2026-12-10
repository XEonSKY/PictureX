import type { ComputedRef, Ref } from 'vue'
import type { AssetSummary, KeybindingActionId, KeybindingOverrides } from '@picturex/contracts'
import { viewerActionMatches } from './keys'
import { isEditingTarget } from './keyboard-target'

/** 键盘路由需要回调的查看器动作。 */
export interface ViewerKeyboardHandlers {
    /** 打开跳序号弹窗 */
    readonly openJump: () => void
    /** 收起侧边面板 */
    readonly closePanels: () => void
    /** 请求关闭查看器（含未保存编辑拦截） */
    readonly requestClose: () => void
    /** 翻页；正数向后、负数向前 */
    readonly step: (delta: number) => void
    /** 放大一档 */
    readonly zoomIn: () => void
    /** 缩小一档 */
    readonly zoomOut: () => void
    /** 回到适应窗口 */
    readonly resetZoom: () => void
    /** 1:1 像素 */
    readonly actualSize: () => void
    /** 填充窗口 */
    readonly fill: () => void
    /** 顺时针旋转 */
    readonly rotate: () => void
    /** 切换窗口全屏 */
    readonly toggleFullscreen: () => void
    /** 打开本地详情 */
    readonly toggleInfo: () => void
    /** 打开第一个插件扩展页 */
    readonly toggleFirstPanel: () => void
    /** 进入编辑 */
    readonly openEditor: () => void
    /** 删除当前资产；回收站模式不会走到这里 */
    readonly remove: (asset: AssetSummary) => void
}

/** 键盘路由依赖的查看器状态。 */
export interface ViewerKeyboardOptions {
    /** 是否处于编辑交互 */
    readonly editing: Ref<boolean>
    /** 键位帮助浮层是否打开 */
    readonly helpOpen: Ref<boolean>
    /** 当前是否为视频 */
    readonly isVideo: Ref<boolean>
    /** 视频播放器实例；就绪后由它优先消费按键 */
    readonly videoPlayer: Ref<{ handleKey: (event: KeyboardEvent) => boolean } | null>
    /** WSAD 热区实例；由它处理按住与连发 */
    readonly hotzone: Ref<{ handleKey: (event: KeyboardEvent) => boolean } | null>
    /** 按住反斜杠时临时显示的相邻资产 */
    readonly compareAsset: Ref<AssetSummary | null>
    /** 当前列表 */
    readonly items: Ref<AssetSummary[]>
    /** 当前下标 */
    readonly index: Ref<number>
    /** 当前缩放倍率 */
    readonly scale: Ref<number>
    /** 右键菜单状态；非空时 Esc 先收菜单 */
    readonly contextMenu: Ref<{ x: number; y: number } | null>
    /** 是否有抽屉面板打开 */
    readonly panelOpen: ComputedRef<boolean>
    /** 读取用户键位覆盖表 */
    readonly overrides: () => Readonly<KeybindingOverrides>
    /** 动作回调 */
    readonly handlers: ViewerKeyboardHandlers
}

/** 键盘路由结果。 */
export interface ViewerKeyboardState {
    /** 按下按键 */
    readonly onKeydown: (event: KeyboardEvent) => void
    /** 松开按键：结束临时对比 */
    readonly onKeyup: (event: KeyboardEvent) => void
}

/**
 * 查看器的键盘路由。
 *
 * 翻页、缩放、对比、视频与热区按键都集中在这里；组件只提供状态与动作回调。
 * 修饰键组合、输入框内按键与编辑态会被过滤，避免和编辑器及应用级快捷键冲突。
 *
 * @param options 查看器状态与动作回调
 * @returns 键盘处理函数
 */
export function useViewerKeyboard(options: ViewerKeyboardOptions): ViewerKeyboardState {
    const { handlers } = options

    /**
     * 判断按键是否命中某个查看器动作。
     *
     * @param event 键盘事件
     * @param action 动作 id
     * @returns 命中时为 true
     */
    function matchesAction(event: KeyboardEvent, action: KeybindingActionId): boolean {
        return viewerActionMatches(event, action, options.overrides())
    }

    /**
     * 松开反斜杠即结束临时对比。
     *
     * @param event 键盘事件
     * @returns 无
     */
    function onKeyup(event: KeyboardEvent): void {
        if (event.key === '\\') {
            options.compareAsset.value = null
        }
    }

    /**
     * 处理键盘导航与视图快捷键。
     *
     * @param event 键盘事件
     * @returns 无
     */
    function onKeydown(event: KeyboardEvent): void {
        // Ctrl/Cmd+G 跳序号：长序列里比一张张翻更快。
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'g') {
            event.preventDefault()
            handlers.openJump()
            return
        }
        if (event.metaKey || event.ctrlKey || event.altKey) {
            return
        }
        // 编辑模式下的按键（Esc 退出、撤销、保存）由编辑器自己处理。
        if (options.editing.value) {
            return
        }
        if (event.key !== 'Escape' && isEditingTarget(event)) {
            return
        }
        // 问号打开键位帮助；帮助打开期间只响应 Esc 与再次按问号，避免下层继续翻页。
        if (event.key === '?') {
            event.preventDefault()
            options.helpOpen.value = !options.helpOpen.value
            return
        }
        if (options.helpOpen.value) {
            if (event.key === 'Escape') {
                event.preventDefault()
                options.helpOpen.value = false
            }
            return
        }
        // 视频就绪后由播放器接管空格、方向键、M、F 与逐帧键；
        // 只有播放器真正消费掉的键才截断，Esc、i、Delete 仍归查看器。
        if (options.isVideo.value && options.videoPlayer.value?.handleKey(event) === true) {
            event.preventDefault()
            return
        }
        // WSAD 热区：前面的输入框与修饰键过滤已生效，这里只处理纯字母按键。
        if (options.hotzone.value?.handleKey(event) === true) {
            event.preventDefault()
            return
        }
        if (event.key === '\\' && options.compareAsset.value === null) {
            // 按住反斜杠临时切到相邻一张：同缩放、同平移，用来比对对焦与表情。
            const previous = options.items.value[options.index.value - 1]
            const next = options.items.value[options.index.value + 1]
            const candidate = previous?.kind === 'image' ? previous : next
            if (candidate?.kind === 'image') {
                options.compareAsset.value = candidate
                event.preventDefault()
            }
            return
        }
        if (matchesAction(event, 'viewer.close')) {
            // 逐层退出：菜单 → 侧边面板 → 查看器。
            if (options.contextMenu.value !== null) {
                options.contextMenu.value = null
            } else if (options.panelOpen.value) {
                handlers.closePanels()
            } else {
                handlers.requestClose()
            }
        } else if (matchesAction(event, 'viewer.prev')) {
            handlers.step(-1)
        } else if (matchesAction(event, 'viewer.next')) {
            handlers.step(1)
        } else if ((event.key === 'a' || event.key === 'A') && options.scale.value <= 1) {
            event.preventDefault()
            handlers.step(-1)
        } else if ((event.key === 'd' || event.key === 'D') && options.scale.value <= 1) {
            event.preventDefault()
            handlers.step(1)
        } else if (matchesAction(event, 'viewer.zoomIn') || event.key === '+') {
            event.preventDefault()
            handlers.zoomIn()
        } else if (matchesAction(event, 'viewer.zoomOut') || event.key === '_') {
            event.preventDefault()
            handlers.zoomOut()
        } else if (matchesAction(event, 'viewer.zoomReset')) {
            handlers.resetZoom()
        } else if (matchesAction(event, 'viewer.actualSize')) {
            handlers.actualSize()
        } else if (matchesAction(event, 'viewer.fill')) {
            handlers.fill()
        } else if (matchesAction(event, 'viewer.rotate')) {
            handlers.rotate()
        } else if (event.key === 'f' || event.key === 'F') {
            void handlers.toggleFullscreen()
        } else if (matchesAction(event, 'viewer.toggleInfo')) {
            handlers.toggleInfo()
        } else if (matchesAction(event, 'viewer.togglePixiv')) {
            handlers.toggleFirstPanel()
        } else if (matchesAction(event, 'viewer.edit')) {
            handlers.openEditor()
        } else if (matchesAction(event, 'viewer.delete')) {
            const asset = options.items.value[options.index.value]
            // 回收站里的资产只能恢复，Delete 不改变状态。
            if (asset) {
                event.preventDefault()
                handlers.remove(asset)
            }
        }
    }

    return { onKeydown, onKeyup }
}
