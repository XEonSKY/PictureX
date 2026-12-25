/**
 * 查看器变换交互：缩放百分比输入、缩放锁定、双击切档、滚轮/拖动与换图重置。
 */
import { computed, ref, watch } from 'vue'
import type { ViewerSurface } from './surface'

/** 变换交互依赖。 */
export interface ViewerTransformOptions {
    /** 缩放/平移/旋转状态机。 */
    readonly surface: ViewerSurface
    /** 是否编辑态。 */
    readonly editing: () => boolean
    /** 是否视频。 */
    readonly isVideo: () => boolean
    /** 当前承载画面的节点。 */
    readonly imageEl: () => HTMLElement | null
    /** 同步变换样式。 */
    readonly syncTransform: () => void
}

/** 创建查看器变换交互组合式。 */
export function useViewerTransform(options: ViewerTransformOptions) {
    const { surface } = options
    /** 缩放锁定：开启后换图保留倍率与旋转，只把平移归零。 */
    const zoomLocked = ref(false)
    const zoomPercent = computed(() => Math.round(surface.scale.value * 100))

    /** 重置缩放与平移。 */
    function resetZoom(): void {
        surface.reset()
    }

    /** 切换缩放锁定。 */
    function toggleZoomLock(): void {
        zoomLocked.value = !zoomLocked.value
    }

    /** 应用工具条输入框里键入的缩放百分比。 */
    function onZoomPercent(percent: number): void {
        surface.setScale(percent / 100)
    }

    /** 双击在适应与 200% 之间切换；视频与编辑模式不改变缩放。 */
    function onDoubleClick(event: MouseEvent): void {
        if (options.editing() || options.isVideo()) {
            return
        }
        surface.onDoubleClick(event)
    }

    /** 换图时重置视图；旋转一并归零。 */
    function resetTransform(): void {
        if (zoomLocked.value) {
            surface.setPan(0, 0)
            return
        }
        resetZoom()
        surface.resetRotation()
    }

    /** 滚轮缩放；编辑模式下滚轮留给画笔面板。 */
    function onWheel(event: WheelEvent): void {
        if (options.editing()) {
            return
        }
        surface.onWheel(event)
    }

    /** 放大后开始拖动；编辑模式下不接管指针。 */
    function onPointerDown(event: PointerEvent): void {
        if (options.editing()) {
            return
        }
        surface.onPointerDown(event)
    }

    watch([surface.scale, surface.rotation, () => options.imageEl()], () => {
        options.syncTransform()
    })

    return {
        zoomLocked,
        zoomPercent,
        resetZoom,
        toggleZoomLock,
        onZoomPercent,
        onDoubleClick,
        resetTransform,
        onWheel,
        onPointerDown,
    }
}
