import type { CropHandle } from '../../../util/crop-geometry'
import type { EditorStroke, EditorTool } from '../../../util/editor-core'

/** 输出格式；动图额外提供 GIF。 */
export type EditorFormat = 'png' | 'jpeg' | 'webp' | 'gif'

/** 工具：三种笔加裁剪。 */
export type EditorToolId = EditorTool | 'crop'

/** 导出载荷。 */
export interface EditorExportPayload {
    /** 编码后的图片数据 */
    blob: Blob
    /** 输出像素宽 */
    width: number
    /** 输出像素高 */
    height: number
    /** 输出格式 */
    format: EditorFormat
}

/** 撤销 / 重做栈里的一笔。 */
export interface EditorHistoryEntry {
    /** 所属帧 */
    frameId: string
    /** 所属图层 */
    layerId: string
    /** 笔迹 */
    stroke: EditorStroke
}

/** 源图任一边超过该像素数时不做编辑。 */
export const MAX_SOURCE_EDGE = 12000

/** 画笔粗细范围（屏幕像素）。 */
export const MIN_BRUSH = 1
/** 画笔粗细上限（屏幕像素）。 */
export const MAX_BRUSH = 64

/** 体积估算画布的最大像素数；8K 原图按比例缩小后再编码。 */
export const MEASURE_PIXELS = 1_600_000

/** 查看模式预览图的最大长边：够看清版面，又不至于每次切换都生成大图。 */
export const PREVIEW_EDGE = 1600

/** 动图最多载入的帧数。 */
export const MAX_GIF_FRAMES = 90

/** 动图载入的总像素预算，避免把整段动图都解成画布占满内存。 */
export const MAX_GIF_PIXELS = 24_000_000

/** 裁剪手柄顺序。 */
export const HANDLES: CropHandle[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w']

/** GIF 最大边长档位。 */
export const GIF_EDGES = [512, 768, 1024, 1536] as const
