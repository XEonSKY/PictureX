import { computed, ref, shallowRef } from 'vue'
import type { CropAspect, CropRect, CropRotation } from '../../../util/crop-geometry'
import { backgroundLayerId, defaultBrushColor } from '../../../util/editor-core'
import type { EditorFrame, EditorLayer, EraserMode } from '../../../util/editor-core'
import { MAX_SOURCE_EDGE } from './use-editor-shared'
import type { EditorFormat, EditorToolId } from './use-editor-shared'

/**
 * 创建编辑器全部响应式状态。
 *
 * @returns 状态引用集合
 */
export function useEditorState() {
    /** 源图。 */
    const image = shallowRef<HTMLImageElement | null>(null)
    /** 各帧画面；静态图只有一项。 */
    const frameImages = shallowRef<CanvasImageSource[]>([])
    /** 帧缩略图（data URL），动图帧条使用。 */
    const frameThumbs = ref<string[]>([])
    /** 源图像素尺寸。 */
    const natural = ref({ width: 0, height: 0 })
    /** 载入中 / 载入失败。 */
    const loading = ref(false)
    const loadFailed = ref(false)
    /** 是否已进入（用于入场动画的分段）。 */
    const shown = ref(false)
    /** 是否存在动图帧。 */
    const animated = ref(false)
    /** 动图帧数超限被截断。 */
    const framesLimited = ref(false)
    /** 是否超过编辑上限。 */
    const oversized = computed(
        () => natural.value.width > MAX_SOURCE_EDGE || natural.value.height > MAX_SOURCE_EDGE,
    )

    /** 编辑状态：旋转、翻转、裁剪、图层与帧。 */
    const rotation = ref<CropRotation>(0)
    const flipH = ref(false)
    const flipV = ref(false)
    const aspect = ref<CropAspect>('free')
    const crop = ref<CropRect>({ x: 0, y: 0, width: 0, height: 0 })
    const tool = ref<EditorToolId>('brush')
    const brushColor = ref(defaultBrushColor)
    const brushSize = ref(8)
    const mosaicSize = ref(24)
    const eraserMode = ref<EraserMode>('transparent')
    const recentColors = ref<string[]>([])
    /** 从图中取色模式：下一次点击画布采样颜色。 */
    const pickMode = ref(false)

    /** 图层与帧模型。 */
    const layers = ref<EditorLayer[]>([])
    const frames = ref<EditorFrame[]>([])
    const frameIndex = ref(0)
    const activeLayerId = ref<string>(backgroundLayerId)
    const layersOpen = ref(false)

    /** 输出设置。 */
    const format = ref<EditorFormat>('png')
    const quality = ref(100)
    const keepAlpha = ref(true)
    const gifMaxEdge = ref<number>(768)
    const settingsOpen = ref(false)
    const exporting = ref(false)
    const estimated = ref<number | null>(null)
    const estimating = ref(false)
    const gifProgress = ref(0)
    const failure = ref<string | null>(null)
    const colorOpen = ref(false)

    /** 底图与笔迹画布。 */
    const baseCanvas = ref<HTMLCanvasElement | null>(null)
    const strokeCanvas = ref<HTMLCanvasElement | null>(null)
    const stageRef = ref<HTMLDivElement | null>(null)

    /** 各图层自己的离屏画布：透明橡皮只擦本层，不会穿透到下层。 */
    const layerCanvases = new Map<string, HTMLCanvasElement>()

    return {
        image,
        frameImages,
        frameThumbs,
        natural,
        loading,
        loadFailed,
        shown,
        animated,
        framesLimited,
        oversized,
        rotation,
        flipH,
        flipV,
        aspect,
        crop,
        tool,
        brushColor,
        brushSize,
        mosaicSize,
        eraserMode,
        recentColors,
        pickMode,
        layers,
        frames,
        frameIndex,
        activeLayerId,
        layersOpen,
        format,
        quality,
        keepAlpha,
        gifMaxEdge,
        settingsOpen,
        exporting,
        estimated,
        estimating,
        gifProgress,
        failure,
        colorOpen,
        baseCanvas,
        strokeCanvas,
        stageRef,
        layerCanvases,
    }
}
