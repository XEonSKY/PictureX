import { AppError } from '../../../renderer/contracts'
import type { AppDatabase } from '../data/database'
import { resolveAlbumAssetPath } from '../data/util'
import { syncAlbumTags } from '../data/album'
import { mergeAssetTags } from '../data/tags'
import { loadSettings } from '../data/settings'
import { probeInference, resolveInferenceTarget, toRuntimeDevice } from './device'
import {
    EMBEDDING_DIM,
    EMBEDDING_MODEL_ID,
    getClipEmbedder,
    normalizeVector,
    type ClipEmbedder,
} from './embedding'
import { findInstalledModelDir } from './models/installed'
import {
    CANDIDATE_LABELS,
    createGenerativeClassifier,
    listPendingAssets,
    resolveAlbumAssetBase,
    type TagMode,
} from './tagging'
import { invalidateAlbumVectorIndex, quantizeVector, writeAssetVector } from '../vector'

/** 索引任务结果。 */
export interface IndexAlbumResult {
    /** 成功写入标签的资产数 */
    readonly tagged: number
    /** 成功写入向量的资产数 */
    readonly indexed: number
    /** 无结果而跳过的资产数 */
    readonly skipped: number
    /** 处理失败的资产数 */
    readonly failed: number
    /** 是否因取消信号提前停止 */
    readonly stopped: boolean
    /** 实际推理设备，如 `dml`、`cpu`、`webgpu` */
    readonly device: string
}

/** 索引任务参数。 */
export interface IndexAlbumOptions {
    /** 应用数据库 */
    readonly database: AppDatabase
    /** 数据目录 */
    readonly dataDir: string
    /** 相册 ID */
    readonly albumId: string
    /** 指定资产序号，省略时按序号顺序处理 */
    readonly seqs?: readonly number[]
    /** 单次最多处理数量，默认 200 */
    readonly limit?: number
    /** 索引方式，默认零样本 */
    readonly mode?: TagMode
    /** 只补向量，不重算标签 */
    readonly vectorOnly?: boolean
    /** 只挑选还缺当前模型向量的资产（后台批量循环用，避免重复处理同一批） */
    readonly onlyMissingVectors?: boolean
    /** 注入嵌入器，用于测试 */
    readonly embedder?: ClipEmbedder
    /** 注入推理设备，省略时按设置解析 */
    readonly device?: string
    /** 取消信号，命中后立即停止处理剩余资产 */
    readonly signal?: AbortSignal
    /** 单条进度回调，参数为本次调用内已处理数与待处理总数 */
    readonly onProgress?: (done: number, total: number) => void
    /** 批量索引循环内延迟同步相册标签，由调用方在整轮结束后统一同步一次 */
    readonly deferTagSync?: boolean
}

/** 写入标签的最低置信度。 */
const MIN_TAG_SCORE = 0.2
/** 单张图片最多写入的标签数。 */
const MAX_TAGS_PER_ASSET = 5
/** 默认单次处理数量。 */
const DEFAULT_LIMIT = 200

/** 待索引的资产行。 */
interface IndexAssetRow {
    /** 资产序号 */
    readonly seq: number
    /** 媒体存储路径 */
    readonly storage_key: string
}

/**
 * 查询还缺少当前模型向量的未删除资产。
 *
 * 后台索引任务按批调用时必须以"缺向量"为筛选条件：只按序号取前 N 个资产会让
 * 批次永远停在同一段资产上，后面的资产拿不到向量，相似检索长期为空。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param limit 最大返回数量
 * @returns 待补向量的资产行，按序号升序
 */
function listAssetsMissingVectors(
    database: AppDatabase,
    albumId: string,
    limit: number,
): IndexAssetRow[] {
    return database
        .prepare(
            `SELECT a.seq AS seq, a.storage_key AS storage_key
             FROM assets AS a
             WHERE a.album_id = ? AND a.deleted_at IS NULL
               AND NOT EXISTS (
                   SELECT 1 FROM asset_vectors AS v
                   WHERE v.album_id = a.album_id AND v.asset_seq = a.seq
                     AND v.model_id = ?
               )
             ORDER BY a.seq ASC LIMIT ?`,
        )
        .all(albumId, EMBEDDING_MODEL_ID, limit) as unknown as IndexAssetRow[]
}

/**
 * 解析当前生效的推理设备名。
 *
 * @param dataDir 数据目录
 * @returns 运行时设备名
 */
async function resolveDevice(dataDir: string): Promise<string> {
    const settings = loadSettings(dataDir)
    const probe = await probeInference()
    const target = resolveInferenceTarget(probe, settings.inferenceEngine, settings.inferenceDevice)
    return toRuntimeDevice(target.engine, target.device).device
}

/**
 * 为零样本模型解析模型目录。
 *
 * @param dataDir 数据目录
 * @returns 模型目录
 * @throws {AppError} 模型未安装时抛出
 */
function resolveModelDir(dataDir: string): string {
    const installed = findInstalledModelDir(dataDir, 'zero-shot')
    if (!installed) {
        throw new AppError('CONFLICT', '未安装零样本模型')
    }
    return installed
}

/**
 * 为相册建立索引：一次视觉前向同时写入标签与向量。
 *
 * 标签与向量分别落到各自表，均为幂等写入；中断后重跑只补缺失部分。
 * AI 打标只补充不删除用户手打标签：`asset_tags` 无来源列，按纯合并语义写入（只 attach）。
 * 每条资产处理后回调一次 `onProgress`；`signal` 命中时立即停止后续资产，
 * 但仍会使相册向量索引缓存失效，保证已写入的向量可见。
 *
 * @param options 索引参数
 * @returns 索引统计、是否提前停止与实际推理设备
 * @throws {AppError} 相册不存在或模型缺失时抛出
 */
export async function indexAlbumAssets(options: IndexAlbumOptions): Promise<IndexAlbumResult> {
    const mode = options.mode ?? 'zero-shot'
    const vectorOnly = options.vectorOnly === true
    const limit = options.limit ?? DEFAULT_LIMIT
    // 指定序号时按调用方要求重算；后台批量循环只处理缺向量的资产，保证批次能推进。
    const useMissing =
        options.onlyMissingVectors === true &&
        (options.seqs === undefined || options.seqs.length === 0)
    const assets = useMissing
        ? listAssetsMissingVectors(options.database, options.albumId, limit)
        : listPendingAssets(options.database, options.albumId, options.seqs, limit)
    const { mediaRoot, loose } = resolveAlbumAssetBase(options.database, options.albumId)

    let tagged = 0
    let indexed = 0
    let skipped = 0
    let failed = 0
    let done = 0
    let stopped = false
    let device = options.device ?? 'cpu'

    let embedder: ClipEmbedder | undefined = options.embedder
    let captioner: ReturnType<typeof createGenerativeClassifier> | undefined
    if (!embedder) {
        device = options.device ?? (await resolveDevice(options.dataDir))
        embedder = await getClipEmbedder(
            options.dataDir,
            resolveModelDir(options.dataDir),
            device,
            CANDIDATE_LABELS,
        )
    }
    if (!vectorOnly && mode === 'generative' && !options.embedder) {
        const captionDir = findInstalledModelDir(options.dataDir, 'generative')
        if (!captionDir) {
            throw new AppError('CONFLICT', '未安装生成式模型')
        }
        captioner = createGenerativeClassifier(captionDir, device)
    }

    for (const asset of assets) {
        if (options.signal?.aborted === true) {
            stopped = true
            break
        }
        try {
            // 散装相册存储键是绝对路径、相册包是相对键；按形态校验防越界（ENG-07）。
            const imagePath = resolveAlbumAssetPath(mediaRoot, asset.storage_key, loose)
            let names: string[] = []
            let vector: Float32Array | undefined
            if (mode === 'zero-shot') {
                vector = await embedder.embedImage(imagePath)
                if (!vectorOnly) {
                    names = embedder
                        .scoreLabels(vector)
                        .filter((item) => item.score >= MIN_TAG_SCORE)
                        .slice(0, MAX_TAGS_PER_ASSET)
                        .map((item) => item.label)
                }
            } else {
                if (!vectorOnly && captioner) {
                    const caption = await captioner(imagePath)
                    names = captionTextToTags(caption.text)
                }
                vector = await embedder.embedImage(imagePath)
            }

            const hasVector = vector !== undefined && vector.length === EMBEDDING_DIM
            const quantized = hasVector
                ? quantizeVector(normalizeVector(new Float32Array(vector!)))
                : undefined
            options.database.transaction(() => {
                if (quantized) {
                    writeAssetVector(options.database, options.albumId, asset.seq, quantized)
                }
                if (!vectorOnly && names.length > 0) {
                    mergeAssetTags(options.database, options.albumId, asset.seq, names)
                }
            })
            if (quantized) {
                indexed += 1
            }
            if (!vectorOnly && names.length > 0) {
                tagged += 1
            }
            if (vectorOnly && !vector) {
                skipped += 1
            }
            if (!vectorOnly && names.length === 0) {
                skipped += 1
            }
        } catch {
            failed += 1
        }
        done += 1
        options.onProgress?.(done, assets.length)
    }

    if (options.signal?.aborted === true) {
        stopped = true
    }
    invalidateAlbumVectorIndex(options.albumId)
    // 打标结果只写进 app.db；批量结束后落一次相册索引，避免 app.db 重建时整批丢失。
    // 后台分批循环可延迟到整轮结束再同步，避免每 50 条就整册重建标签关联。
    if (tagged > 0 && options.deferTagSync !== true) {
        syncAlbumTags(options.database, options.albumId)
    }
    return { tagged, indexed, skipped, failed, stopped, device }
}

/**
 * 把生成式描述切分为标签（保留首字母大写与长度过滤）。
 *
 * @param text 图片描述
 * @returns 标签名列表
 */
function captionTextToTags(text: string): string[] {
    const stop = new Set([
        'a',
        'an',
        'the',
        'and',
        'or',
        'of',
        'in',
        'on',
        'at',
        'to',
        'with',
        'for',
        'from',
        'is',
        'are',
        'this',
        'that',
        'image',
        'photo',
        'picture',
    ])
    const tags: string[] = []
    const seen = new Set<string>()
    for (const token of text.toLowerCase().split(/[^a-z0-9]+/)) {
        if (token.length < 3 || stop.has(token) || seen.has(token)) {
            continue
        }
        seen.add(token)
        tags.push(token)
        if (tags.length >= 8) {
            break
        }
    }
    return tags
}
