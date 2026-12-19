import { onBeforeUnmount, ref, watch, type Ref } from 'vue'

/** 编辑画布在查看器舞台里的落位（相对舞台左上角）。 */
export interface EditorFrameRect {
    /** 左偏移 */
    x: number
    /** 上偏移 */
    y: number
    /** 宽度 */
    width: number
    /** 高度 */
    height: number
}

/**
 * 跟踪图片在舞台里的实时落位，供编辑层贴住图片。
 *
 * 平移、缩放、旋转都会改图片的显示框，因此逐帧读取实时矩形：
 * 进入编辑、窗口缩放与查看模式下缩放之后都能重新对齐。
 *
 * @param image 图片节点
 * @param viewport 舞台节点
 * @param active 是否处于编辑模式
 * @returns 编辑层落位
 */
export function useEditorFrame(
    image: Ref<HTMLElement | null>,
    viewport: Ref<HTMLElement | null>,
    active: Ref<boolean>,
): Ref<EditorFrameRect> {
    const frame = ref<EditorFrameRect>({ x: 0, y: 0, width: 0, height: 0 })
    let handle: number | null = null

    /**
     * 读取一次实时矩形；节点缺失时保持上一次的值。
     *
     * @returns 无
     */
    function sync(): void {
        const element = image.value
        const box = viewport.value
        if (!element || !box) {
            return
        }
        const rect = element.getBoundingClientRect()
        const view = box.getBoundingClientRect()
        frame.value = {
            x: rect.left - view.left,
            y: rect.top - view.top,
            width: rect.width,
            height: rect.height,
        }
    }

    /**
     * 停止逐帧跟踪。
     *
     * @returns 无
     */
    function stop(): void {
        if (handle !== null) {
            window.cancelAnimationFrame(handle)
            handle = null
        }
    }

    /**
     * 逐帧跟踪图片落位。
     *
     * @returns 无
     */
    function track(): void {
        sync()
        handle = window.requestAnimationFrame(track)
    }

    watch(
        active,
        (value) => {
            if (value) {
                stop()
                track()
            } else {
                stop()
            }
        },
        { immediate: true },
    )

    onBeforeUnmount(stop)

    return frame
}
