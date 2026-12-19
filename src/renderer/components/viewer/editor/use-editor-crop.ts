import { nextTick, ref } from 'vue'
import type { ComputedRef, Ref } from 'vue'
import {
    applyAspect,
    clampRect,
    moveRect,
    rectForAspect,
    resizeRect,
} from '../../../util/crop-geometry'
import type { CropAspect, CropHandle, CropRect, CropRotation } from '../../../util/crop-geometry'
import type { EditorToolId } from './use-editor-shared'

/** 裁剪、旋转与翻转的依赖。 */
export interface EditorCropDeps {
    /** 当前工具 */
    tool: Ref<EditorToolId>
    /** 裁剪框 */
    crop: Ref<CropRect>
    /** 裁剪比例 */
    aspect: Ref<CropAspect>
    /** 旋转角度 */
    rotation: Ref<CropRotation>
    /** 水平翻转 */
    flipH: Ref<boolean>
    /** 垂直翻转 */
    flipV: Ref<boolean>
    /** 显示空间尺寸 */
    displaySize: ComputedRef<{ width: number; height: number }>
    /** 舞台落位 */
    view: ComputedRef<{ scale: number; width: number; height: number; left: number; top: number }>
    /** 重绘全部图层 */
    repaint: () => void
    /** 安排一次体积估算 */
    scheduleMeasure: () => void
}

/**
 * 创建裁剪框拖拽、比例切换与旋转翻转逻辑。
 *
 * @param deps 裁剪依赖
 * @returns 裁剪操作与生命周期清理
 */
export function useEditorCrop(deps: EditorCropDeps) {
    /** 拖动会话：裁剪框移动 / 缩放。 */
    const drag = ref<{
        mode: 'move' | 'resize'
        handle: CropHandle | null
        startClientX: number
        startClientY: number
        rect: CropRect
    } | null>(null)

    /**
     * 把裁剪框重置为指定比例的整框。
     *
     * @param next 比例预设
     * @returns 无
     */
    function resetCrop(next: CropAspect): void {
        deps.crop.value = rectForAspect(next, deps.displaySize.value)
    }

    /**
     * 切换裁剪比例。
     *
     * @param next 目标比例
     * @returns 无
     */
    function chooseAspect(next: CropAspect): void {
        deps.aspect.value = next
        deps.crop.value = clampRect(
            applyAspect(deps.crop.value, next, deps.displaySize.value, 'center'),
            deps.displaySize.value,
        )
        deps.scheduleMeasure()
    }

    /**
     * 顺时针旋转 90°：裁剪框按新方向回到整框，笔迹仍贴在源图上。
     *
     * @returns 无
     */
    function rotate(): void {
        const order: CropRotation[] = [0, 90, 180, 270]
        const index = order.indexOf(deps.rotation.value)
        deps.rotation.value = order[(index + 1) % order.length] ?? 0
        resetCrop(deps.aspect.value)
        void nextTick(() => {
            deps.repaint()
            deps.scheduleMeasure()
        })
    }

    /** 切换水平翻转。 */
    function toggleFlipH(): void {
        deps.flipH.value = !deps.flipH.value
        void nextTick(() => {
            deps.repaint()
            deps.scheduleMeasure()
        })
    }

    /** 切换垂直翻转。 */
    function toggleFlipV(): void {
        deps.flipV.value = !deps.flipV.value
        void nextTick(() => {
            deps.repaint()
            deps.scheduleMeasure()
        })
    }

    /**
     * 开始裁剪拖拽：框内移动，手柄缩放。
     *
     * @param mode 操作类型
     * @param handle 手柄方位
     * @param event 指针事件
     * @returns 无
     */
    function startCropDrag(
        mode: 'move' | 'resize',
        handle: CropHandle | null,
        event: PointerEvent,
    ): void {
        if (deps.tool.value !== 'crop') {
            return
        }
        event.preventDefault()
        drag.value = {
            mode,
            handle,
            startClientX: event.clientX,
            startClientY: event.clientY,
            rect: deps.crop.value,
        }
        window.addEventListener('pointermove', onCropMove)
        window.addEventListener('pointerup', stopCropDrag)
        window.addEventListener('pointercancel', stopCropDrag)
    }

    /**
     * 裁剪拖拽中的位移换算。
     *
     * @param event 指针事件
     * @returns 无
     */
    function onCropMove(event: PointerEvent): void {
        const session = drag.value
        if (!session) {
            return
        }
        const scale = deps.view.value.scale > 0 ? deps.view.value.scale : 1
        const dx = (event.clientX - session.startClientX) / scale
        const dy = (event.clientY - session.startClientY) / scale
        if (session.mode === 'move') {
            deps.crop.value = moveRect(session.rect, dx, dy, deps.displaySize.value)
            return
        }
        if (session.handle) {
            deps.crop.value = resizeRect(
                session.rect,
                session.handle,
                dx,
                dy,
                deps.displaySize.value,
                deps.aspect.value,
            )
        }
        deps.scheduleMeasure()
    }

    /**
     * 结束裁剪拖拽。
     *
     * @returns 无
     */
    function stopCropDrag(): void {
        if (!drag.value) {
            return
        }
        drag.value = null
        window.removeEventListener('pointermove', onCropMove)
        window.removeEventListener('pointerup', stopCropDrag)
        window.removeEventListener('pointercancel', stopCropDrag)
    }

    /**
     * 释放裁剪资源：移除可能残留的拖拽监听。
     *
     * @returns 无
     */
    function dispose(): void {
        drag.value = null
        window.removeEventListener('pointermove', onCropMove)
        window.removeEventListener('pointerup', stopCropDrag)
        window.removeEventListener('pointercancel', stopCropDrag)
    }

    return {
        resetCrop,
        chooseAspect,
        rotate,
        toggleFlipH,
        toggleFlipV,
        startCropDrag,
        stopCropDrag,
        dispose,
    }
}
