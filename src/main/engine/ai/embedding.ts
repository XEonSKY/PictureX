import { AppError } from '../../../renderer/contracts'
import { join } from 'node:path'
import { existsSync } from 'node:fs'

/** 当前图像向量模型标识；模型换代时必须更换该值以触发重建。 */
export const EMBEDDING_MODEL_ID = 'clip-vit-b32-q8-v1'

/** 图像向量维度。 */
export const EMBEDDING_DIM = 512

/** 向量量化方式。 */
export const EMBEDDING_QUANT = 'int8'

/**
 * CLIP 嵌入器：图像与文本共用同一次会话，输出同空间向量。
 */
export interface ClipEmbedder {
    /** 图像向量（L2 归一化） */
    readonly embedImage: (imagePath: string) => Promise<Float32Array>
    /** 文本向量（L2 归一化） */
    readonly embedText: (text: string) => Promise<Float32Array>
    /** 相对标签集的余弦相似度，未提供标签时为空 */
    readonly scoreLabels: (vector: Float32Array) => Array<{ label: string; score: number }>
    /** 释放底层资源 */
    readonly dispose: () => void
}

/** 会话运行签名。 */
type SessionRun = (inputs: Record<string, unknown>) => Promise<Record<string, unknown>>

/** 向量张量最小结构。 */
interface EmbedTensor {
    readonly data: Float32Array
    readonly dims: readonly number[]
}

/** 图像预处理尺寸，CLIP 固定 224。 */
const IMAGE_SIZE = 224

/**
 * 把张量归一化为单位向量。
 *
 * @param vector 原始向量
 * @returns 归一化向量；零向量原样返回
 */
export function normalizeVector(vector: Float32Array): Float32Array {
    let norm = 0
    for (let index = 0; index < vector.length; index += 1) {
        norm += vector[index]! * vector[index]!
    }
    const length = Math.sqrt(norm)
    if (!Number.isFinite(length) || length === 0) {
        return vector
    }
    for (let index = 0; index < vector.length; index += 1) {
        vector[index] = vector[index]! / length
    }
    return vector
}

/**
 * 创建 CLIP 嵌入器。
 *
 * 只加载一次模型；标签文本向量在首次使用时计算并缓存，之后每张图只需一次视觉前向。
 *
 * @param modelDir 本地零样本模型目录
 * @param device 推理设备，默认 cpu
 * @param labels 候选标签集，用于打分
 * @returns 嵌入器
 * @throws {AppError} 模型目录缺失或会话不可用时抛出
 */
async function createClipEmbedder(
    modelDir: string,
    device = 'cpu',
    labels: readonly string[] = [],
): Promise<ClipEmbedder> {
    if (!existsSync(modelDir)) {
        throw new AppError('CONFLICT', '未安装零样本模型')
    }
    const transformers = await import('@huggingface/transformers')
    const processor = await transformers.AutoProcessor.from_pretrained(modelDir, {
        local_files_only: true,
    })
    const tokenizer = await transformers.AutoTokenizer.from_pretrained(modelDir, {
        local_files_only: true,
    })
    const model = await transformers.CLIPModel.from_pretrained(modelDir, {
        dtype: 'q8',
        device: device as never,
        local_files_only: true,
    })
    const session = (model as unknown as { sessions?: Record<string, { run: SessionRun }> })
        .sessions?.['model']
    if (!session) {
        throw new AppError('UNAVAILABLE', '零样本模型缺少合并会话，无法生成向量')
    }

    // 与零样本 pipeline 一致：logits = logit_scale · cos，再按标签维度做 softmax；
    // 尺度由首次标签编码时的 logits_per_image 反解得到，避免硬编码。
    let logitScale = 100

    const dummyText = tokenizer(['x'], { padding: true, truncation: true })
    const dummyImage = new transformers.Tensor(
        'float32',
        new Float32Array(3 * IMAGE_SIZE * IMAGE_SIZE),
        [1, 3, IMAGE_SIZE, IMAGE_SIZE],
    )

    /**
     * 运行一次合并会话并取出指定输出。
     *
     * @param inputs 会话输入
     * @param key 输出名
     * @returns 向量
     */
    const runOne = async (inputs: Record<string, unknown>, key: string): Promise<Float32Array> => {
        const output = await session.run(inputs)
        const tensor = output[key] as EmbedTensor | undefined
        if (!tensor || !tensor.data) {
            throw new AppError('UNAVAILABLE', '零样本模型输出缺少向量')
        }
        return normalizeVector(new Float32Array(tensor.data))
    }

    let labelMatrix: Float32Array[] | undefined
    /**
     * 计算并缓存标签文本向量。
     *
     * @returns 标签向量矩阵
     */
    const ensureLabels = async (): Promise<Float32Array[]> => {
        if (!labelMatrix) {
            // 逐条编码：CLIP 文本塔按 token 最大值定位句尾，批量 padding 会取错位置。
            const vectors: Float32Array[] = []
            const scales: number[] = []
            for (const label of labels) {
                const encoded = tokenizer([`This is a photo of ${label}.`], {
                    truncation: true,
                })
                const output = await session.run({
                    input_ids: encoded.input_ids,
                    attention_mask: encoded.attention_mask,
                    pixel_values: dummyImage,
                })
                const text = output['text_embeds'] as EmbedTensor | undefined
                const image = output['image_embeds'] as EmbedTensor | undefined
                const logits = output['logits_per_image'] as EmbedTensor | undefined
                if (!text || !image || !logits) {
                    throw new AppError('UNAVAILABLE', '零样本模型输出缺少文本向量')
                }
                const textVector = normalizeVector(new Float32Array(text.data))
                const imageVector = normalizeVector(new Float32Array(image.data))
                let dot = 0
                for (let index = 0; index < EMBEDDING_DIM; index += 1) {
                    dot += textVector[index]! * imageVector[index]!
                }
                const logit = logits.data[0]
                if (logit !== undefined && Math.abs(dot) > 1e-6) {
                    scales.push(logit / dot)
                }
                vectors.push(textVector)
            }
            if (scales.length > 0) {
                const sorted = [...scales].sort((left, right) => left - right)
                logitScale = sorted[Math.floor(sorted.length / 2)]!
            }
            labelMatrix = vectors
        }
        return labelMatrix
    }

    /**
     * 以缓存标签矩阵计算相似度，复算方式与零样本 pipeline 的 softmax 一致。
     *
     * @param vector 图像向量
     * @returns 标签与相似度，按相似度降序
     */
    const scoreLabels = (vector: Float32Array): Array<{ label: string; score: number }> => {
        if (!labelMatrix || labels.length === 0) {
            return []
        }
        const logits = labelMatrix.map((label) => {
            let dot = 0
            for (let index = 0; index < EMBEDDING_DIM; index += 1) {
                dot += label[index]! * vector[index]!
            }
            return dot * logitScale
        })
        let max = -Infinity
        for (const value of logits) {
            if (value > max) {
                max = value
            }
        }
        let total = 0
        const exps = logits.map((value) => {
            const exp = Math.exp(value - max)
            total += exp
            return exp
        })
        return labels
            .map((label, index) => ({ label, score: exps[index]! / total }))
            .sort((left, right) => right.score - left.score)
    }

    if (labels.length > 0) {
        await ensureLabels()
    }

    return {
        embedImage: async (imagePath) => {
            const image = await transformers.load_image(imagePath)
            const pixels = await processor([image])
            return runOne(
                {
                    input_ids: dummyText.input_ids,
                    attention_mask: dummyText.attention_mask,
                    pixel_values: pixels.pixel_values,
                },
                'image_embeds',
            )
        },
        embedText: async (text) => {
            const encoded = tokenizer([text], { padding: true, truncation: true })
            return runOne(
                {
                    input_ids: encoded.input_ids,
                    attention_mask: encoded.attention_mask,
                    pixel_values: dummyImage,
                },
                'text_embeds',
            )
        },
        scoreLabels: (vector) => scoreLabels(vector),
        dispose: () => {
            labelMatrix = undefined
        },
    }
}

/** 嵌入器缓存键：同时区分模型目录与候选标签集，避免不同配置复用同一实例。 */
function cacheKey(
    dataDir: string,
    device: string,
    modelDir: string,
    labels: readonly string[],
): string {
    return `${dataDir}::${device}::${modelDir}::${String(labels.length)}::${labels.join('\u0001')}`
}

const embedderCache = new Map<string, Promise<ClipEmbedder>>()
/**
 * 嵌入器缓存上限：CLIP 会话很重，切换 device/标签集会不断累积且 `dispose` 只清标签矩阵、
 * 不释放会话（会话随 Map 项被丢弃后由 GC 回收）。限制条数即可封顶常驻内存（ENG-10）。
 */
const MAX_EMBEDDER_CACHE = 3

/**
 * 写入缓存并按插入顺序淘汰最旧实例。
 *
 * @param key 缓存键
 * @param created 新建的嵌入器 Promise
 * @returns 无
 */
function rememberEmbedder(key: string, created: Promise<ClipEmbedder>): void {
    embedderCache.set(key, created)
    while (embedderCache.size > MAX_EMBEDDER_CACHE) {
        const oldest = embedderCache.keys().next().value
        if (oldest === undefined) {
            break
        }
        const evicted = embedderCache.get(oldest)
        embedderCache.delete(oldest)
        // 释放被驱逐实例的标签矩阵；会话本体交给 GC。
        void evicted?.then((embedder) => embedder.dispose()).catch(() => undefined)
    }
}

/**
 * 按数据目录与设备复用嵌入器；首次调用加载模型，之后零成本。
 *
 * @param dataDir 数据目录
 * @param modelDir 模型目录
 * @param device 推理设备
 * @param labels 候选标签集
 * @returns 嵌入器
 */
export function getClipEmbedder(
    dataDir: string,
    modelDir: string,
    device: string,
    labels: readonly string[] = [],
): Promise<ClipEmbedder> {
    const key = cacheKey(dataDir, device, modelDir, labels)
    const cached = embedderCache.get(key)
    if (cached) {
        return cached
    }
    const created = createClipEmbedder(modelDir, device, labels)
    rememberEmbedder(key, created)
    created.catch(() => embedderCache.delete(key))
    return created
}

/**
 * 构造模型目录下的零样本模型路径。
 *
 * @param dataDir 数据目录
 * @param modelId 模型 ID
 * @returns 目录绝对路径
 */
export function modelDirOf(dataDir: string, modelId: string): string {
    return join(dataDir, 'models', 'v2', modelId)
}
