import { computeThumbnailAverageHash, renderMediumThumbnail } from './analyze-decode'
import { isLocalFileReady, logLocalFileIssueOnce } from './local-file'
import {
    probeImageMetadata,
    renderThumbnail,
    renderThumbnailWithMetadata,
    renderVideoFrame,
} from './image'
import { resolveFfmpegPath } from './ffmpeg'
import { probeFileMetadata } from '../import/probe'
import { coreLogger } from '../util/logger'
import { thumbLargeSize } from '../../../renderer/contracts/thumbnail-sizes'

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
    /** 已有的 1200 档缩略图字节；存在时直接派生中图与 pHash，避免重新解码原图 */
    readonly existingLarge?: Uint8Array
}

/** 资产分析结果，可在 worker 与主线程之间传输。 */
export interface AnalyzeAssetResult {
    /** 540 档中图字节；失败为 null */
    readonly thumbMedium: Uint8Array | null
    /** 1200 档大图字节；失败为 null */
    readonly thumbLarge: Uint8Array | null
    /** 平均值哈希；视频或失败为 null */
    readonly phash: string | null
    /** 修正后的原始宽 */
    readonly width: number
    /** 修正后的原始高 */
    readonly height: number
    /** EXIF 方向 */
    readonly orientation: number
    /** 图片拍摄时间（毫秒）；无 EXIF 或视频为 null */
    readonly takenAt: number | null
    /** 文件元数据（含 `_probed` 标记）；视频仅标记已探测 */
    readonly meta: Record<string, unknown>
}

/** 分析阶段生成 1200 档 WebP 的质量：一次解码后再派生 540 档中图。 */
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
 * 原图（视频为首帧）先渲染 1200 档大图，再由这份字节派生 540 档中图与 pHash，
 * 完整解码只发生一次。pHash 基于大图字节计算：8×8 平均哈希对缩放不敏感。
 * 各步骤独立捕获错误；派生步骤依赖大图字节，缺失时其余派生为空。
 *
 * @param input 分析输入
 * @returns 分析结果
 */
export async function analyzeAssetFile(input: AnalyzeAssetInput): Promise<AnalyzeAssetResult> {
    const existingLarge = input.existingLarge
    const hasExistingLarge = existingLarge !== undefined && existingLarge.length > 0
    let width = input.width ?? 0
    let height = input.height ?? 0
    let orientation = 1
    let thumbMedium: Uint8Array | null = null
    let thumbLarge: Uint8Array | null = null
    let phash: string | null = null
    let takenAt: number | null = null
    let meta: Record<string, unknown> = { _probed: true }
    // 原图可能已被用户手动删除或随移动盘拔走：按空结果返回，不进入解码链路。
    // 整册缺失时只记一条日志（键固定），避免每个文件都刷一条失败记录。
    if (!hasExistingLarge && !isLocalFileReady(input.path)) {
        logLocalFileIssueOnce('analysis:missing-source', '分析源文件缺失，已跳过', input.path)
        return {
            thumbMedium: null,
            thumbLarge: null,
            phash: null,
            width: input.width ?? 0,
            height: input.height ?? 0,
            orientation: 1,
            takenAt: null,
            meta,
        }
    }
    let source: string | Buffer = input.path
    if (input.kind === 'video') {
        try {
            source = await renderVideoFrame(input.path, resolveFfmpegPath())
        } catch (error) {
            reportStepFailure('抽帧', error)
            return {
                thumbMedium: null,
                thumbLarge: null,
                phash: null,
                width,
                height,
                orientation,
                takenAt: null,
                meta,
            }
        }
    }

    // 元数据与缩略图独立：EXIF 探测失败不影响缩略图与哈希生成。
    if (input.kind === 'image') {
        try {
            const probed = await probeFileMetadata(input.path)
            takenAt = probed.takenAt
            meta = probed.meta
        } catch {
            // 保持仅含 _probed 标记的空元数据，不阻断后续步骤。
        }
    }

    // 唯一一次完整解码：原图或视频帧 → 1200 档 WebP（HEIC 由 renderThumbnail 兜底）。
    let baseThumbnail: Buffer | null = null
    if (input.kind === 'image') {
        if (hasExistingLarge) {
            // 已有大档缩略图：直接复用，只补齐中档与 pHash，避免整张重新解码。
            const existing = Buffer.from(existingLarge)
            baseThumbnail = existing
            thumbLarge = new Uint8Array(existing)
        } else {
            try {
                // 一次打开同时拿元数据与 1200 档大图，少一次 sharp open/头解析。
                const rendered = await renderThumbnailWithMetadata(
                    source,
                    thumbLargeSize,
                    analyzeQuality,
                )
                baseThumbnail = rendered.data
                thumbLarge = new Uint8Array(baseThumbnail)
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
        }
    } else {
        try {
            baseThumbnail = await renderThumbnail(source, thumbLargeSize, analyzeQuality)
            thumbLarge = new Uint8Array(baseThumbnail)
        } catch (error) {
            reportStepFailure('视频缩略图', error)
        }
    }

    if (baseThumbnail !== null) {
        try {
            thumbMedium = new Uint8Array(await renderMediumThumbnail(baseThumbnail, analyzeQuality))
        } catch (error) {
            reportStepFailure('中图缩略图', error)
        }

        if (input.kind === 'image') {
            try {
                phash = await computeThumbnailAverageHash(baseThumbnail)
            } catch (error) {
                reportStepFailure('平均值哈希', error)
            }
        }
    }

    return { thumbMedium, thumbLarge, phash, width, height, orientation, takenAt, meta }
}
