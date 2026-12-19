import { readFile, stat } from 'node:fs/promises'
import { AppError } from '../../../../renderer/contracts'
import { normalizeTagKey } from '../../data/tags'
import { moduleFetch } from '../../data/net/proxy'

/** 打标预测。 */
export interface TagPrediction {
    /** 标签名，用于 Pixiv 查询与去重 */
    readonly name: string
    /** 置信度 0–1 */
    readonly score: number
    /** 显示名 */
    readonly displayName?: string
}

/** 打标输入。 */
export interface TagInput {
    /** 文件路径 */
    readonly path: string
    /** MIME 类型 */
    readonly mime?: string
    /** 宽 */
    readonly width?: number
    /** 高 */
    readonly height?: number
}

/** 统一打标器接口。 */
export interface Tagger {
    /** 打标器 ID */
    readonly id: string
    /** 类型 */
    readonly kind: 'zero-shot' | 'generative' | 'external'
    /**
     * 是否可用。
     *
     * @returns 可用性
     */
    available: () => Promise<boolean> | boolean
    /**
     * 生成标签。
     *
     * @param input 打标输入
     * @returns 预测列表
     */
    tag: (input: TagInput) => Promise<TagPrediction[]>
    /**
     * 释放资源。
     *
     * @returns 无
     */
    dispose?: () => void
}

/** 外部打标器参数。 */
export interface ExternalTaggerOptions {
    /** 打标器 ID */
    readonly id: string
    /** 兼容 OpenAI 的服务端点 */
    readonly endpoint: string
    /** API Key */
    readonly apiKey?: string
    /** 模型名 */
    readonly model?: string
    /**
     * 是否允许把原图上传到外部端点。
     *
     * 必须由用户显式开启（首次启用时应有明确告知），默认关闭：
     * 关闭状态下 {@link ExternalTagger.available} 恒为 false，`tag` 直接抛错，绝不会出网。
     */
    readonly enabled?: boolean
    /** 单张图片大小上限，默认 20 MB */
    readonly maxBytes?: number
    /** 请求超时，默认 30 秒 */
    readonly timeoutMs?: number
    /** 注入 fetch，便于测试 */
    readonly fetchImpl?: typeof fetch
}

/** 外部打标响应。 */
interface ExternalResponse {
    tags?: { name?: unknown; score?: unknown; display_name?: unknown }[]
}

/**
 * 兼容 OpenAI 视觉接口的外部打标器。
 */
export class ExternalTagger implements Tagger {
    readonly id: string
    readonly kind = 'external' as const
    private readonly endpoint: string
    private readonly apiKey?: string
    private readonly model: string
    private readonly enabled: boolean
    private readonly maxBytes: number
    private readonly timeoutMs: number
    private readonly fetchImpl: typeof fetch

    /**
     * 创建外部打标器。
     *
     * @param options 参数
     */
    constructor(options: ExternalTaggerOptions) {
        this.id = options.id
        this.endpoint = options.endpoint.replace(/\/$/, '')
        this.apiKey = options.apiKey
        this.model = options.model ?? 'vision-tagger'
        this.enabled = options.enabled === true
        this.maxBytes = options.maxBytes ?? 20 * 1024 * 1024
        this.timeoutMs = options.timeoutMs ?? 30_000
        this.fetchImpl = options.fetchImpl ?? moduleFetch('ai')
    }

    /**
     * 仅在用户显式开启且已配置端点时可用。
     *
     * @returns 可用性
     */
    available(): boolean {
        return this.enabled && this.endpoint.length > 0
    }

    /**
     * 调用外部端点打标。
     *
     * 注意：本方法会把**原图**发送到用户配置的端点，因此未显式启用时直接拒绝。
     *
     * @param input 打标输入
     * @returns 预测列表
     * @throws {AppError} 未启用、图片过大、请求失败或响应非法时抛出
     */
    async tag(input: TagInput): Promise<TagPrediction[]> {
        if (!this.enabled) {
            throw new AppError('UNAVAILABLE', '外部打标未启用，原图不会上传')
        }
        const size = (await stat(input.path)).size
        if (size > this.maxBytes) {
            throw new AppError('BAD_REQUEST', `图片超过外部打标上限（${String(size)} 字节）`)
        }
        const image = (await readFile(input.path)).toString('base64')
        const response = await this.fetchImpl(`${this.endpoint}/v1/vision/tags`, {
            method: 'POST',
            signal: AbortSignal.timeout(this.timeoutMs),
            headers: {
                'content-type': 'application/json',
                ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
            },
            body: JSON.stringify({ model: this.model, image, mime: input.mime }),
        })
        if (!response.ok) {
            throw new AppError('UNAVAILABLE', `外部打标失败：HTTP ${String(response.status)}`)
        }
        const payload = (await response.json()) as ExternalResponse
        if (!Array.isArray(payload.tags)) {
            throw new AppError('UNAVAILABLE', '外部打标响应缺少 tags')
        }
        return payload.tags
            .filter((tag) => typeof tag.name === 'string' && tag.name.length > 0)
            .map((tag) => ({
                name: String(tag.name),
                score: typeof tag.score === 'number' ? tag.score : 0,
                ...(typeof tag.display_name === 'string' ? { displayName: tag.display_name } : {}),
            }))
    }
}

/** 内存打标器，用于本地零样本/生成式占位与测试。 */
export class StaticTagger implements Tagger {
    readonly id: string
    readonly kind: 'zero-shot' | 'generative'
    private readonly predictions: TagPrediction[]
    private readonly enabled: boolean

    /**
     * 创建静态打标器。
     *
     * @param id 打标器 ID
     * @param kind 类型
     * @param predictions 固定输出
     * @param enabled 是否可用
     */
    constructor(
        id: string,
        kind: 'zero-shot' | 'generative',
        predictions: TagPrediction[],
        enabled = true,
    ) {
        this.id = id
        this.kind = kind
        this.predictions = predictions
        this.enabled = enabled
    }

    /**
     * 可用性。
     *
     * @returns 是否启用
     */
    available(): boolean {
        return this.enabled
    }

    /**
     * 返回固定标签。
     *
     * @returns 预测列表
     */
    async tag(): Promise<TagPrediction[]> {
        return this.predictions
    }
}

/**
 * 多打标器链：按顺序回退，失败时尝试下一个。
 *
 * @param taggers 打标器列表
 * @param preferred 优先 ID 顺序
 * @returns 组合打标器
 */
export function createTaggerChain(
    taggers: readonly Tagger[],
    preferred: readonly string[] = [],
): Tagger {
    const ordered = [...taggers].sort((left, right) => {
        const leftIndex = preferred.indexOf(left.id)
        const rightIndex = preferred.indexOf(right.id)
        return (
            (leftIndex < 0 ? Number.MAX_SAFE_INTEGER : leftIndex) -
            (rightIndex < 0 ? Number.MAX_SAFE_INTEGER : rightIndex)
        )
    })
    return {
        id: `chain:${ordered.map((tagger) => tagger.id).join('+')}`,
        kind: 'zero-shot',
        available: async () => {
            for (const tagger of ordered) {
                if (await tagger.available()) {
                    return true
                }
            }
            return false
        },
        tag: async (input) => {
            let lastError: unknown
            for (const tagger of ordered) {
                try {
                    if (!(await tagger.available())) {
                        continue
                    }
                    const predictions = await tagger.tag(input)
                    return mergePredictions(predictions)
                } catch (error) {
                    lastError = error
                }
            }
            if (lastError instanceof Error) {
                throw lastError
            }
            throw new AppError('UNAVAILABLE', '没有可用的打标器')
        },
        dispose: () => {
            for (const tagger of ordered) {
                tagger.dispose?.()
            }
        },
    }
}

/**
 * 合并同名预测，保留最高分。
 *
 * @param predictions 预测列表
 * @returns 去重后的预测
 */
export function mergePredictions(predictions: readonly TagPrediction[]): TagPrediction[] {
    const merged = new Map<string, TagPrediction>()
    for (const prediction of predictions) {
        const key = normalizeTagKey(prediction.name)
        const existing = merged.get(key)
        if (!existing || prediction.score > existing.score) {
            merged.set(key, prediction)
        }
    }
    return [...merged.values()].sort((left, right) => right.score - left.score)
}
