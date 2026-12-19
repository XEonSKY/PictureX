import { computed } from 'vue'
import type { ComputedRef, Ref } from 'vue'
import { rotationOutputSize } from '../../../util/crop-geometry'
import type { CropRect, CropRotation } from '../../../util/crop-geometry'
import {
    applyMatrix,
    devicePixelRatio,
    editorMatrix,
    invert,
    previewMatrix,
} from '../../../util/editor-core'
import type { AffineMatrix } from '../../../util/editor-core'

/** 舞台几何计算的依赖。 */
export interface EditorGeometryDeps {
    /** 舞台上的显示框 */
    frame: () => { x: number; y: number; width: number; height: number }
    /** 源图像素尺寸 */
    natural: Ref<{ width: number; height: number }>
    /** 旋转角度 */
    rotation: Ref<CropRotation>
    /** 水平翻转 */
    flipH: Ref<boolean>
    /** 垂直翻转 */
    flipV: Ref<boolean>
    /** 裁剪框 */
    crop: Ref<CropRect>
    /** 笔迹画布，用于把指针位置换算成显示坐标 */
    strokeCanvas: Ref<HTMLCanvasElement | null>
}

/** 舞台几何：显示尺寸、落位、矩阵与坐标换算。 */
export interface EditorGeometry {
    /** 当前旋转方向下的显示空间尺寸 */
    displaySize: ComputedRef<{ width: number; height: number }>
    /** 显示框里的实际落位 */
    view: ComputedRef<{ scale: number; width: number; height: number; left: number; top: number }>
    /** 画布在查看器画布坐标系里的位置与尺寸 */
    stageStyle: ComputedRef<Record<string, string>>
    /** 源坐标 → 显示坐标的逆矩阵 */
    inverseMatrix: ComputedRef<AffineMatrix>
    /** 裁剪框在舞台上的像素位置 */
    cropStyle: ComputedRef<Record<string, string>>
    /**
     * 显示画布的像素尺寸。
     *
     * @returns 像素宽高
     */
    canvasPixels: () => { width: number; height: number }
    /**
     * 源坐标 → 预览画布像素坐标的矩阵。
     *
     * @returns 仿射矩阵
     */
    displayMatrix: () => AffineMatrix
    /**
     * 把指针位置换算成显示空间像素。
     *
     * @param event 指针事件
     * @returns 显示坐标
     */
    toDisplay: (event: PointerEvent) => { x: number; y: number }
    /**
     * 显示坐标换算回源图坐标。
     *
     * @param point 显示坐标
     * @returns 源坐标
     */
    toSource: (point: { x: number; y: number }) => { x: number; y: number }
}

/**
 * 计算编辑舞台的显示尺寸、落位与坐标矩阵。
 *
 * @param deps 几何依赖
 * @returns 几何计算结果
 */
export function useEditorGeometry(deps: EditorGeometryDeps): EditorGeometry {
    /** 当前旋转方向下的显示空间尺寸。 */
    const displaySize = computed(() => rotationOutputSize(deps.natural.value, deps.rotation.value))

    /** 显示框里的实际落位：等比缩放并居中。 */
    const view = computed(() => {
        const display = displaySize.value
        const box = deps.frame()
        if (display.width <= 0 || display.height <= 0 || box.width <= 0 || box.height <= 0) {
            return { scale: 1, width: 0, height: 0, left: 0, top: 0 }
        }
        const scale = Math.min(box.width / display.width, box.height / display.height)
        return {
            scale,
            width: display.width * scale,
            height: display.height * scale,
            left: (box.width - display.width * scale) / 2,
            top: (box.height - display.height * scale) / 2,
        }
    })

    /** 画布在查看器画布坐标系里的位置与尺寸。 */
    const stageStyle = computed<Record<string, string>>(() => ({
        left: String(deps.frame().x + view.value.left) + 'px',
        top: String(deps.frame().y + view.value.top) + 'px',
        width: String(view.value.width) + 'px',
        height: String(view.value.height) + 'px',
    }))

    /** 源坐标 → 显示坐标的逆矩阵，用于把指针位置换算回源图。 */
    const inverseMatrix = computed(() =>
        invert(
            editorMatrix(
                deps.natural.value,
                deps.rotation.value,
                deps.flipH.value,
                deps.flipV.value,
            ),
        ),
    )

    /** 裁剪框在舞台上的像素位置。 */
    const cropStyle = computed<Record<string, string>>(() => ({
        left: String(deps.crop.value.x * view.value.scale) + 'px',
        top: String(deps.crop.value.y * view.value.scale) + 'px',
        width: String(deps.crop.value.width * view.value.scale) + 'px',
        height: String(deps.crop.value.height * view.value.scale) + 'px',
    }))

    /**
     * 显示画布的像素尺寸。
     *
     * @returns 像素宽高
     */
    function canvasPixels(): { width: number; height: number } {
        const dpr = devicePixelRatio()
        return {
            width: Math.max(1, Math.round(view.value.width * dpr)),
            height: Math.max(1, Math.round(view.value.height * dpr)),
        }
    }

    /**
     * 源坐标 → 预览画布像素坐标的矩阵。
     *
     * @returns 仿射矩阵
     */
    function displayMatrix(): AffineMatrix {
        return previewMatrix(
            deps.natural.value,
            deps.rotation.value,
            deps.flipH.value,
            deps.flipV.value,
            view.value.scale * devicePixelRatio(),
        )
    }

    /**
     * 把指针位置换算成显示空间像素。
     *
     * @param event 指针事件
     * @returns 显示坐标
     */
    function toDisplay(event: PointerEvent): { x: number; y: number } {
        const canvas = deps.strokeCanvas.value
        const display = displaySize.value
        if (!canvas) {
            return { x: 0, y: 0 }
        }
        const rect = canvas.getBoundingClientRect()
        if (rect.width <= 0 || rect.height <= 0) {
            return { x: 0, y: 0 }
        }
        return {
            x: ((event.clientX - rect.left) / rect.width) * display.width,
            y: ((event.clientY - rect.top) / rect.height) * display.height,
        }
    }

    /**
     * 显示坐标换算回源图坐标。
     *
     * @param point 显示坐标
     * @returns 源坐标
     */
    function toSource(point: { x: number; y: number }): { x: number; y: number } {
        return applyMatrix(inverseMatrix.value, point)
    }

    return {
        displaySize,
        view,
        stageStyle,
        inverseMatrix,
        cropStyle,
        canvasPixels,
        displayMatrix,
        toDisplay,
        toSource,
    }
}
