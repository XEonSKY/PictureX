import { computed, nextTick, ref } from 'vue'
import type { ComputedRef, Ref } from 'vue'
import { backgroundLayerId, clampOpacity } from '../../../util/editor-core'
import type { EditorFrame, EditorLayer, EditorStroke } from '../../../util/editor-core'
import { rectForAspect } from '../../../util/crop-geometry'
import type { CropAspect, CropRect, CropRotation } from '../../../util/crop-geometry'
import { t } from '../../../util/i18n'
import type { EditorHistoryEntry } from './use-editor-shared'

/** 文档模型的依赖。 */
export interface EditorDocumentDeps {
    /** 进入编辑时的旋转角度 */
    initialRotation: () => CropRotation
    /** 源图元素 */
    image: Ref<HTMLImageElement | null>
    /** 各帧画面 */
    frameImages: Ref<CanvasImageSource[]>
    /** 帧缩略图 */
    frameThumbs: Ref<string[]>
    /** 是否存在动图帧 */
    animated: Ref<boolean>
    /** 动图帧数是否被截断 */
    framesLimited: Ref<boolean>
    /** 旋转角度 */
    rotation: Ref<CropRotation>
    /** 水平翻转 */
    flipH: Ref<boolean>
    /** 垂直翻转 */
    flipV: Ref<boolean>
    /** 裁剪比例 */
    aspect: Ref<CropAspect>
    /** 裁剪框 */
    crop: Ref<CropRect>
    /** 图层 */
    layers: Ref<EditorLayer[]>
    /** 帧 */
    frames: Ref<EditorFrame[]>
    /** 当前帧序号 */
    frameIndex: Ref<number>
    /** 当前图层标识 */
    activeLayerId: Ref<string>
    /** 图层面板是否展开 */
    layersOpen: Ref<boolean>
    /** 各图层离屏画布 */
    layerCanvases: Map<string, HTMLCanvasElement>
    /** 当前旋转方向下的显示空间尺寸 */
    displaySize: ComputedRef<{ width: number; height: number }>
    /** 重绘全部图层 */
    repaint: () => void
    /** 安排一次体积估算 */
    scheduleMeasure: () => void
    /** 丢弃正在绘制的笔迹 */
    cancelStroke: () => void
}

/**
 * 创建编辑器的图层、帧与撤销模型。
 *
 * @param deps 文档依赖
 * @returns 文档状态与操作方法
 */
export function useEditorDocument(deps: EditorDocumentDeps) {
    /** 撤销 / 重做栈。 */
    const history = ref<EditorHistoryEntry[]>([])
    const redoHistory = ref<EditorHistoryEntry[]>([])

    /** 图层 id 自增序号，删除后不复用。 */
    let layerSeq = 1

    /** 当前帧。 */
    const currentFrame = computed<EditorFrame | null>(
        () => deps.frames.value[deps.frameIndex.value] ?? null,
    )

    /** 当前帧画面；静态图就是原图。 */
    const currentImage = computed<CanvasImageSource | null>(
        () => deps.frameImages.value[deps.frameIndex.value] ?? deps.image.value,
    )

    /** 当前图层。 */
    const activeLayer = computed<EditorLayer | null>(
        () => deps.layers.value.find((layer) => layer.id === deps.activeLayerId.value) ?? null,
    )

    /** 图层按从上到下列出（数组末尾是最上层）。 */
    const orderedLayers = computed<EditorLayer[]>(() => deps.layers.value.slice().reverse())

    /** 是否有可撤销 / 可重做的笔迹。 */
    const canUndo = computed(() => history.value.length > 0)
    const canRedo = computed(() => redoHistory.value.length > 0)

    /** 是否有未保存的内容改动：笔迹、图层、旋转、翻转或裁剪。 */
    const dirty = computed(() => {
        if (history.value.length > 0 || deps.layers.value.length > 1) {
            return true
        }
        if (
            deps.rotation.value !== deps.initialRotation() ||
            deps.flipH.value ||
            deps.flipV.value
        ) {
            return true
        }
        const full = rectForAspect('free', deps.displaySize.value)
        const current = deps.crop.value
        return (
            Math.abs(current.x - full.x) > 0.5 ||
            Math.abs(current.y - full.y) > 0.5 ||
            Math.abs(current.width - full.width) > 0.5 ||
            Math.abs(current.height - full.height) > 0.5
        )
    })

    /**
     * 取某一帧某一图层的笔迹；缺失时补一个空数组。
     *
     * @param layerId 图层标识
     * @param frame 目标帧，默认当前帧
     * @returns 笔迹数组
     */
    function layerInk(
        layerId: string,
        frame: EditorFrame | null = currentFrame.value,
    ): EditorStroke[] {
        if (!frame) {
            return []
        }
        const existing = frame.ink[layerId]
        if (existing) {
            return existing
        }
        const created: EditorStroke[] = []
        frame.ink[layerId] = created
        return created
    }

    /**
     * 记录一笔到撤销栈。
     *
     * @param stroke 笔迹
     * @param layerId 所属图层
     * @returns 无
     */
    function commitStroke(stroke: EditorStroke, layerId: string): void {
        const frame = currentFrame.value
        if (frame) {
            history.value.push({ frameId: frame.id, layerId, stroke })
        }
    }

    /**
     * 撤销一笔。
     *
     * @returns 无
     */
    function undo(): void {
        const entry = history.value.pop()
        if (!entry) {
            return
        }
        const frame = deps.frames.value.find((item) => item.id === entry.frameId)
        const list = frame?.ink[entry.layerId]
        if (list) {
            const index = list.lastIndexOf(entry.stroke)
            if (index >= 0) {
                list.splice(index, 1)
            }
        }
        redoHistory.value.push(entry)
        deps.repaint()
        deps.scheduleMeasure()
    }

    /**
     * 重做一笔。
     *
     * @returns 无
     */
    function redo(): void {
        const entry = redoHistory.value.pop()
        if (!entry) {
            return
        }
        const frame = deps.frames.value.find((item) => item.id === entry.frameId)
        if (frame) {
            layerInk(entry.layerId, frame).push(entry.stroke)
        }
        history.value.push(entry)
        deps.repaint()
        deps.scheduleMeasure()
    }

    /**
     * 重置编辑模型：一层背景、一帧、空笔迹。
     *
     * @returns 无
     */
    function resetModel(): void {
        layerSeq = 1
        deps.layers.value = [{ id: backgroundLayerId, visible: true, opacity: 1 }]
        deps.activeLayerId.value = backgroundLayerId
        deps.frameIndex.value = 0
        deps.animated.value = false
        deps.framesLimited.value = false
        deps.frameThumbs.value = []
        deps.frameImages.value = []
        deps.layersOpen.value = false
        history.value = []
        redoHistory.value = []
        deps.frames.value = [{ id: 'frame-1', delayMs: 0, ink: { [backgroundLayerId]: [] } }]
    }

    /**
     * 重置全部编辑状态：旋转、翻转、裁剪、笔迹与图层。
     *
     * @returns 无
     */
    function resetDocument(): void {
        deps.rotation.value = 0
        deps.flipH.value = false
        deps.flipV.value = false
        deps.aspect.value = 'free'
        deps.crop.value = rectForAspect('free', deps.displaySize.value)
        deps.layers.value = deps.layers.value.filter((layer) => layer.id === backgroundLayerId)
        deps.layerCanvases.clear()
        deps.activeLayerId.value = backgroundLayerId
        for (const frame of deps.frames.value) {
            frame.ink = { [backgroundLayerId]: [] }
        }
        history.value = []
        redoHistory.value = []
        void nextTick(() => {
            deps.repaint()
            deps.scheduleMeasure()
        })
    }

    /**
     * 新建图层：所有帧同步加一条空笔迹列表，保证结构一致。
     *
     * @returns 无
     */
    function addLayer(): void {
        layerSeq += 1
        const id = 'layer-' + String(layerSeq)
        deps.layers.value = [...deps.layers.value, { id, visible: true, opacity: 1 }]
        for (const frame of deps.frames.value) {
            frame.ink[id] = []
        }
        deps.activeLayerId.value = id
        deps.layersOpen.value = true
        deps.repaint()
        deps.scheduleMeasure()
    }

    /**
     * 删除图层；背景层不可删除。
     *
     * @param id 图层标识
     * @returns 无
     */
    function removeLayer(id: string): void {
        if (id === backgroundLayerId) {
            return
        }
        deps.layers.value = deps.layers.value.filter((layer) => layer.id !== id)
        for (const frame of deps.frames.value) {
            delete frame.ink[id]
        }
        deps.layerCanvases.delete(id)
        history.value = history.value.filter((entry) => entry.layerId !== id)
        redoHistory.value = redoHistory.value.filter((entry) => entry.layerId !== id)
        if (deps.activeLayerId.value === id) {
            deps.activeLayerId.value = backgroundLayerId
        }
        deps.repaint()
        deps.scheduleMeasure()
    }

    /**
     * 调整图层顺序；背景层始终在最底下。
     *
     * @param id 图层标识
     * @param delta 正数向上（更靠近观察者）
     * @returns 无
     */
    function moveLayer(id: string, delta: number): void {
        const index = deps.layers.value.findIndex((layer) => layer.id === id)
        const target = index + delta
        if (index <= 0 || target <= 0 || target >= deps.layers.value.length) {
            return
        }
        const next = deps.layers.value.slice()
        const [item] = next.splice(index, 1)
        if (!item) {
            return
        }
        next.splice(target, 0, item)
        deps.layers.value = next
        deps.repaint()
    }

    /**
     * 切换图层可见性。
     *
     * @param id 图层标识
     * @returns 无
     */
    function toggleLayer(id: string): void {
        const layer = deps.layers.value.find((item) => item.id === id)
        if (!layer) {
            return
        }
        layer.visible = !layer.visible
        deps.repaint()
        deps.scheduleMeasure()
    }

    /**
     * 选中图层；隐藏的图层选中时自动打开，避免画了看不见。
     *
     * @param id 图层标识
     * @returns 无
     */
    function selectLayer(id: string): void {
        deps.activeLayerId.value = id
        const layer = deps.layers.value.find((item) => item.id === id)
        if (layer && !layer.visible) {
            layer.visible = true
            deps.repaint()
        }
    }

    /**
     * 修改当前图层不透明度。
     *
     * @param value 0–1
     * @returns 无
     */
    function setActiveOpacity(value: number): void {
        const layer = activeLayer.value
        if (!layer || layer.id === backgroundLayerId) {
            return
        }
        layer.opacity = clampOpacity(value)
        deps.repaint()
        deps.scheduleMeasure()
    }

    /**
     * 图层显示名称。
     *
     * @param layer 图层
     * @returns 名称
     */
    function layerName(layer: EditorLayer): string {
        if (layer.id === backgroundLayerId) {
            return t('editor.layerBackground')
        }
        const index = deps.layers.value.findIndex((item) => item.id === layer.id)
        return t('editor.layerLabel', { index: Math.max(1, index) })
    }

    /**
     * 切换动画帧。
     *
     * @param index 帧序号
     * @returns 无
     */
    function setFrame(index: number): void {
        if (index < 0 || index >= deps.frames.value.length || index === deps.frameIndex.value) {
            return
        }
        deps.cancelStroke()
        deps.frameIndex.value = index
        deps.repaint()
        deps.scheduleMeasure()
    }

    return {
        history,
        redoHistory,
        currentFrame,
        currentImage,
        activeLayer,
        orderedLayers,
        canUndo,
        canRedo,
        dirty,
        layerInk,
        commitStroke,
        undo,
        redo,
        resetModel,
        resetDocument,
        addLayer,
        removeLayer,
        moveLayer,
        toggleLayer,
        selectLayer,
        setActiveOpacity,
        layerName,
        setFrame,
    }
}
