import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import type { DeviceType } from '@huggingface/transformers'
import { AppError } from '../../../renderer/contracts'
import type { AppDatabase } from '../data/database'
import { isLooseAlbum } from '../data/album/loose'
import { resolveAlbumAssetPath } from '../data/util'
import { syncAlbumTags } from '../data/album'
import { mergeAssetTags } from '../data/tags'
import { loadSettings } from '../data/settings'
import { probeInference, resolveInferenceTarget, toRuntimeDevice } from './device'
import { findInstalledModelDir } from './models/installed'

/** 零样本标签分类器：返回图片的候选标签与置信度。 */
export type TagClassifier = (imagePath: string) => Promise<Array<{ label: string; score: number }>>

/** 生成式描述分类器：返回图片的文本描述。 */
export type GenerativeClassifier = (imagePath: string) => Promise<{ text: string }>

/** 打标模式：零样本分类或生成式描述。 */
export type TagMode = 'zero-shot' | 'generative'

/** 内置零样本候选标签。 */
export const CANDIDATE_LABELS = [
    'landscape',
    'portrait',
    'people',
    'animal',
    'pet',
    'food',
    'architecture',
    'vehicle',
    'document',
    'screenshot',
    'artwork',
    'nature',
    'city',
    'night scene',
    'beach',
    'mountain',
    'flower',
    'sky',
    'water',
    'indoor',
] as const

/** 打标统计。 */
export interface TagAlbumResult {
    /** 成功写入标签的资产数 */
    readonly tagged: number
    /** 无标签而跳过的资产数 */
    readonly skipped: number
    /** 分类或写入失败的资产数 */
    readonly failed: number
}

/** 相册打标参数。 */
export interface TagAlbumOptions {
    /** 应用数据库 */
    readonly database: AppDatabase
    /** 数据目录，用于定位已安装模型 */
    readonly dataDir: string
    /** 相册 ID */
    readonly albumId: string
    /** 指定资产序号，省略时按顺序处理全部未删除资产 */
    readonly seqs?: readonly number[]
    /** 单次最多处理数量，默认 200 */
    readonly limit?: number
    /** 打标模式，默认零样本 */
    readonly mode?: TagMode
    /** 注入分类器，省略时按模式使用对应的本地模型 */
    readonly classifier?: TagClassifier | GenerativeClassifier
}

/** 写入标签的最低置信度。 */
const MIN_TAG_SCORE = 0.2
/** 单张图片最多写入的标签数。 */
const MAX_TAGS_PER_ASSET = 5
/** 默认单次处理数量。 */
const DEFAULT_LIMIT = 200
/** 生成式描述最多写入的标签数。 */
const MAX_CAPTION_TAGS = 8
/** 生成式描述中需要过滤的停用词。 */
const CAPTION_STOP_WORDS = new Set([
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
    'was',
    'were',
    'be',
    'this',
    'that',
    'it',
    'its',
    'image',
    'photo',
    'picture',
])

/** 推理管道调用签名。 */
type ZeroShotRunner = (imagePath: string, labels: string[]) => Promise<unknown>

/** 生成式推理管道调用签名。 */
type ImageToTextRunner = (imagePath: string) => Promise<unknown>

/** 资产查询原始行。 */
interface AssetRow {
    seq: number
    storage_key: string
}

/**
 * 把推理输出归一化为按置信度降序的标签列表。
 *
 * @param raw 推理管道输出
 * @returns 标签与置信度列表
 */
function normalizeScores(raw: unknown): Array<{ label: string; score: number }> {
    if (!Array.isArray(raw)) {
        return []
    }
    const scores: Array<{ label: string; score: number }> = []
    for (const item of raw) {
        if (typeof item !== 'object' || item === null) {
            continue
        }
        const record = item as { label?: unknown; score?: unknown }
        if (typeof record.label !== 'string' || record.label.trim() === '') {
            continue
        }
        const score = typeof record.score === 'number' ? record.score : Number(record.score ?? 0)
        if (!Number.isFinite(score)) {
            continue
        }
        scores.push({ label: record.label.trim(), score })
    }
    return scores.sort((left, right) => right.score - left.score)
}

/**
 * 创建零样本标签分类器。
 *
 * 推理管道按需加载并复用；模型目录不存在时立即抛错。
 *
 * @param modelDir 本地模型目录
 * @param device 推理设备，默认 CPU
 * @returns 标签分类器
 * @throws {AppError} 模型目录不存在时抛出 CONFLICT
 */
export function createZeroShotClassifier(modelDir: string, device?: string): TagClassifier {
    if (!existsSync(modelDir)) {
        throw new AppError('CONFLICT', '未安装零样本模型')
    }

    let loading: Promise<ZeroShotRunner> | undefined
    const load = (): Promise<ZeroShotRunner> => {
        loading ??= (async () => {
            const { pipeline } = await import('@huggingface/transformers')
            const runner = await pipeline('zero-shot-image-classification', modelDir, {
                device: (device ?? 'cpu') as DeviceType,
                // 目录里只有量化权重，且文件由应用自行管理，禁止运行时联网补文件。
                dtype: 'q8',
                local_files_only: true,
            })
            return runner as unknown as ZeroShotRunner
        })()
        return loading
    }

    return async (imagePath) => {
        const runner = await load()
        return normalizeScores(await runner(imagePath, [...CANDIDATE_LABELS]))
    }
}

/**
 * 把生成式管道输出归一化为单条文本描述。
 *
 * @param raw 推理管道输出
 * @returns 文本描述，无法解析时为空字符串
 */
function normalizeCaption(raw: unknown): string {
    if (typeof raw === 'string') {
        return raw.trim()
    }
    if (!Array.isArray(raw)) {
        return ''
    }
    for (const item of raw) {
        if (typeof item === 'string' && item.trim() !== '') {
            return item.trim()
        }
        if (typeof item === 'object' && item !== null) {
            const text = (item as { generated_text?: unknown }).generated_text
            if (typeof text === 'string' && text.trim() !== '') {
                return text.trim()
            }
        }
    }
    return ''
}

/**
 * 创建生成式描述分类器（ViT-GPT2 类 image-to-text）。
 *
 * 推理管道按需加载并复用；模型目录不存在时立即抛错。
 *
 * @param modelDir 本地模型目录
 * @param device 推理设备，默认 CPU
 * @returns 生成式描述分类器
 * @throws {AppError} 模型目录不存在时抛出 CONFLICT
 */
export function createGenerativeClassifier(
    modelDir: string,
    device?: string,
): GenerativeClassifier {
    if (!existsSync(modelDir)) {
        throw new AppError('CONFLICT', '未安装生成式模型')
    }

    let loading: Promise<ImageToTextRunner> | undefined
    const load = (): Promise<ImageToTextRunner> => {
        loading ??= (async () => {
            const { pipeline } = await import('@huggingface/transformers')
            const runner = await pipeline('image-to-text', modelDir, {
                device: (device ?? 'cpu') as DeviceType,
                dtype: 'q8',
                local_files_only: true,
            })
            return runner as unknown as ImageToTextRunner
        })()
        return loading
    }

    return async (imagePath) => {
        const runner = await load()
        return { text: normalizeCaption(await runner(imagePath)) }
    }
}

/**
 * 把生成式描述切分为标签列表。
 *
 * 忽略大小写、非字母数字字符、停用词与长度不足 3 的词，去重后最多保留 8 个。
 *
 * @param text 图片描述
 * @returns 标签名列表
 */
export function captionsToTags(text: string): string[] {
    const tags: string[] = []
    const seen = new Set<string>()
    for (const token of text.toLowerCase().split(/[^a-z0-9]+/)) {
        if (token.length < 3 || CAPTION_STOP_WORDS.has(token) || seen.has(token)) {
            continue
        }
        seen.add(token)
        tags.push(token)
        if (tags.length >= MAX_CAPTION_TAGS) {
            break
        }
    }
    return tags
}

/**
 * 解析推理设备与模型目录。
 *
 * 读取设置中的推理引擎与执行设备，按硬件探测结果解析后映射为运行时设备；
 * 不可用时自动回退 CPU。
 *
 * @param dataDir 数据目录
 * @param mode 打标模式
 * @returns 对应模式的分类器
 * @throws {AppError} 对应模型未安装时抛出 CONFLICT
 */
async function resolveClassifier(
    dataDir: string,
    mode: TagMode,
): Promise<TagClassifier | GenerativeClassifier> {
    const settings = loadSettings(dataDir)
    const probe = await probeInference()
    const target = resolveInferenceTarget(probe, settings.inferenceEngine, settings.inferenceDevice)
    const runtime = toRuntimeDevice(target.engine, target.device)
    const modelDir = findInstalledModelDir(dataDir, mode)
    if (!modelDir) {
        throw new AppError(
            'CONFLICT',
            mode === 'generative' ? '未安装生成式模型' : '未安装零样本模型',
        )
    }
    return mode === 'generative'
        ? createGenerativeClassifier(modelDir, runtime.device)
        : createZeroShotClassifier(modelDir, runtime.device)
}

/**
 * 读取相册媒体根目录的绝对路径。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @returns 媒体根绝对路径
 * @throws {AppError} 相册不存在时抛出 NOT_FOUND
 */
export function resolveAlbumMediaRoot(database: AppDatabase, albumId: string): string {
    const row = database.prepare('SELECT root_path FROM albums WHERE id = ?').get(albumId) as
        { root_path: string } | undefined
    if (!row) {
        throw new AppError('NOT_FOUND', '相册不存在')
    }

    return resolve(row.root_path)
}

/**
 * 读取相册的媒体根与散装形态标记，供资产路径越界校验使用。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @returns 媒体根绝对路径与是否逻辑（散装）相册
 * @throws {AppError} 相册不存在时抛出 NOT_FOUND
 */
export function resolveAlbumAssetBase(
    database: AppDatabase,
    albumId: string,
): { mediaRoot: string; loose: boolean } {
    const row = database.prepare('SELECT root_path, kind FROM albums WHERE id = ?').get(albumId) as
        { root_path: string; kind: string } | undefined
    if (!row) {
        throw new AppError('NOT_FOUND', '相册不存在')
    }
    return { mediaRoot: resolve(row.root_path), loose: isLooseAlbum(row.kind, row.root_path) }
}

/**
 * 查询待打标的未删除资产。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param seqs 指定序号，省略时查询全部
 * @param limit 最大返回数量
 * @returns 资产行
 */
export function listPendingAssets(
    database: AppDatabase,
    albumId: string,
    seqs: readonly number[] | undefined,
    limit: number,
): AssetRow[] {
    if (seqs && seqs.length > 0) {
        const placeholders = seqs.map(() => '?').join(', ')
        return database
            .prepare(
                `SELECT seq, storage_key FROM assets
                 WHERE album_id = ? AND deleted_at IS NULL AND seq IN (${placeholders})
                 ORDER BY seq ASC LIMIT ?`,
            )
            .all(albumId, ...seqs, limit) as unknown as AssetRow[]
    }
    return database
        .prepare(
            `SELECT seq, storage_key FROM assets
             WHERE album_id = ? AND deleted_at IS NULL
             ORDER BY seq ASC LIMIT ?`,
        )
        .all(albumId, limit) as unknown as AssetRow[]
}

/**
 * 为相册资产执行零样本或生成式打标并写入标签。
 *
 * 单张资产失败只计入统计并继续；模型缺失时在开始阶段抛错。
 * AI 打标只补充标签，不删除用户手打标签：`asset_tags` 没有来源列，无法区分上一轮
 * AI 产出，因此按纯合并语义写入（只 attach），本轮未再出现的旧 AI 标签也不会回收。
 *
 * @param input 打标参数
 * @returns 打标统计
 * @throws {AppError} 未安装对应模型或相册不存在时抛出
 */
export async function tagAlbumAssets(input: TagAlbumOptions): Promise<TagAlbumResult> {
    const mode = input.mode ?? 'zero-shot'
    const classifier = input.classifier ?? (await resolveClassifier(input.dataDir, mode))

    const { mediaRoot, loose } = resolveAlbumAssetBase(input.database, input.albumId)
    const assets = listPendingAssets(
        input.database,
        input.albumId,
        input.seqs,
        input.limit ?? DEFAULT_LIMIT,
    )

    let tagged = 0
    let skipped = 0
    let failed = 0
    for (const asset of assets) {
        try {
            // 散装相册存储键是绝对路径、相册包是相对键；按形态校验防越界（ENG-07）。
            const imagePath = resolveAlbumAssetPath(mediaRoot, asset.storage_key, loose)
            let names: string[]
            if (mode === 'generative') {
                const caption = await (classifier as GenerativeClassifier)(imagePath)
                names = captionsToTags(caption.text)
            } else {
                const scores = await (classifier as TagClassifier)(imagePath)
                names = [...scores]
                    .filter((score) => score.score >= MIN_TAG_SCORE)
                    .sort((left, right) => right.score - left.score)
                    .slice(0, MAX_TAGS_PER_ASSET)
                    .map((score) => score.label)
            }
            if (names.length === 0) {
                skipped += 1
                continue
            }
            mergeAssetTags(input.database, input.albumId, asset.seq, names)
            tagged += 1
        } catch {
            failed += 1
        }
    }

    // 标签只写进 app.db；批量结束后落一次相册索引，避免 app.db 重建时整批丢失。
    if (tagged > 0) {
        syncAlbumTags(input.database, input.albumId)
    }

    return { tagged, skipped, failed }
}
