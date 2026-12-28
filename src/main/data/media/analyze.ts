import { computeThumbnailAverageHash, renderSmallThumbnail } from './analyze-decode'
import { isLocalFileReady, logLocalFileIssueOnce } from './local-file'
import {
    probeImageMetadata,
    renderThumbnail,
    renderThumbnailWithMetadata,
    renderVideoFrame,
} from './image'
import { resolveFfmpegPath } from './ffmpeg'
import { coreLogger } from '../util/logger'

/** 资产分析输入。 */
export interface AnalyzeAssetInput {
    /** 媒体绝对路径 */
    readonly path: string
    /** 媒体类型 */
    readonly kind: 'image' | 'video'
    /** 已知原始宽 */
    readonly width?: number
    /** 已知原始高 */
    readonly height?: number
}

/** 资产分析结果，可在 worker 与主线程之间传输。 */
export interface AnalyzeAssetResult {
    /** 256 档缩略图字节；失败为 null */
    readonly thumb: Uint8Array | null
    /** 64 档缩略图字节，用于占位与密集网格；失败为 null */
    readonly thumbSmall: Uint8Array | null
    /** 平均值哈希；视频或失败为 null */
    readonly phash: string | null
    /** 修正后的原始宽 */
    readonly width: number
    /** 修正后的原始高 */
    readonly height: number
    /** EXIF 方向 */
    readonly orientation: number
}

/** 缩略图档位与分析质量。 */
const analyzeThumbSize = 256
/** 分析阶段生成 256 档 WebP 的质量：略高于旧值，减少小屏网格的细节损失。 */
const analyzeQuality = 84

/**
 * 记录单步失败，不中断后续分析步骤。
 *
 * @param step 步骤名
 * @param error 错误
 * @returns 无
 */
function reportStepFailure(step: string, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error)
    coreLogger.warn('Media analysis step failed', { step, message })
}

/**
 * 分析媒体资产：缩略图、平均值哈希与尺寸修正，整条链路只完整解码一次。
 *
 * 原图（视频为首帧）先渲染 256 档 WebP，再由这份字节派生 64 档与 pHash，
 * 完整解码由 4 次降到 1 次；2000 万像素 JPEG 单次解码约 100-200ms，省下的正是这部分。
 * pHash 因此基于 256 档中间图计算：8×8 平均哈希先统一缩放再比较，对缩放不敏感。
 * 各步骤独立捕获错误，失败只丢该步结果；派生步骤依赖 256 档字节，缺失时其余派生为空。
 *
 * @param input 分析输入
 * @returns 分析结果
 */
export async function analyzeAssetFile(input: AnalyzeAssetInput): Promise<AnalyzeAssetResult> {
    // 原图可能已被用户手动删除或随移动盘拔走：按空结果返回，不进入解码链路。
    // 整册缺失时只记一条日志（键固定），避免每个文件都刷一条失败记录。
    if (!isLocalFileReady(input.path)) {
        logLocalFileIssueOnce('analysis:missing-source', '分析源文件缺失，已跳过', input.path)
        return {
            thumb: null,
            thumbSmall: null,
            phash: null,
            width: input.width ?? 0,
            height: input.height ?? 0,
            orientation: 1,
        }
    }
    let width = input.width ?? 0
    let height = input.height ?? 0
    let orientation = 1
    let thumb: Uint8Array | null = null
    let thumbSmall: Uint8Array | null = null
    let phash: string | null = null

    let source: string | Buffer = input.path
    if (input.kind === 'video') {
        try {
            source = await renderVideoFrame(input.path, resolveFfmpegPath())
        } catch (error) {
            reportStepFailure('抽帧', error)
            return {
                thumb: null,
                thumbSmall: null,
                phash: null,
                width,
                height,
                orientation,
            }
        }
    }

    // 唯一一次完整解码：原图或视频帧 → 256 档 WebP（HEIC 由 renderThumbnail 兜底）。
    let baseThumbnail: Buffer | null = null
    if (input.kind === 'image') {
        try {
            // 一次打开同时拿元数据与 256 档缩略图，少一次 sharp open/头解析。
            const rendered = await renderThumbnailWithMetadata(
                source,
                analyzeThumbSize,
                analyzeQuality,
            )
            baseThumbnail = rendered.data
            thumb = new Uint8Array(baseThumbnail)
            width = rendered.metadata.width > 0 ? rendered.metadata.width : width
            height = rendered.metadata.height > 0 ? rendered.metadata.height : height
            orientation = rendered.metadata.orientation
        } catch (error) {
            reportStepFailure('缩略图', error)
            // 缩略图失败时仍尽量保留尺寸，供列表占位使用。
            try {
                const metadata = await probeImageMetadata(input.path)
                width = metadata.width > 0 ? metadata.width : width
                height = metadata.height > 0 ? metadata.height : height
                orientation = metadata.orientation
            } catch (metadataError) {
                reportStepFailure('元数据', metadataError)
            }
        }
    } else {
        try {
            baseThumbnail = await renderThumbnail(source, analyzeThumbSize, analyzeQuality)
            thumb = new Uint8Array(baseThumbnail)
        } catch (error) {
            reportStepFailure('视频缩略图', error)
        }
    }

    if (baseThumbnail !== null) {
        try {
            thumbSmall = new Uint8Array(await renderSmallThumbnail(baseThumbnail, analyzeQuality))
        } catch (error) {
            reportStepFailure('小尺寸缩略图', error)
        }

        if (input.kind === 'image') {
            try {
                phash = await computeThumbnailAverageHash(baseThumbnail)
            } catch (error) {
                reportStepFailure('平均值哈希', error)
            }
        }
    }

    return { thumb, thumbSmall, phash, width, height, orientation }
}
