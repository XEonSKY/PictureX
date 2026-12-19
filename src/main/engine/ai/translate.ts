import { AppError } from '../../../renderer/contracts'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { modelDirectory, readModelCatalog } from './models/catalog-file'

/** 单次查询的最大译出 token 数。 */
const MAX_NEW_TOKENS = 64

/** 查询翻译后端类型。 */
type TranslatorKind = 'llm' | 'mt'

/** 查询翻译器。 */
export interface QueryTranslator {
    /**
     * 把查询翻译为英文。
     *
     * @param text 原始查询
     * @returns 英文查询；无法翻译时返回空字符串
     */
    readonly translate: (text: string) => Promise<string>
    /** 后端类型：通用小模型或专用机器翻译 */
    readonly kind: TranslatorKind
    /** 释放资源 */
    readonly dispose: () => void
}

/**
 * 判断文本是否需要翻译为英文。
 *
 * 只含 ASCII 字母与常见标点视为英文，直接跳过，避免无谓延迟。
 *
 * @param text 查询文本
 * @returns 是否需要翻译
 */
export function needsTranslation(text: string): boolean {
    if (text.trim().length === 0) {
        return false
    }
    // 非 ASCII 即可视为需要翻译；不写成字符范围正则以免触发 no-control-regex。
    return Array.from(text).some((char) => (char.codePointAt(0) ?? 0) > 0x7f)
}

/**
 * 摄影与内容域中文术语表：MT 对短查询里的构图、光线与圈层名词经常译错，
 * 命中术语表的部分直接给出英文，只有剩余片段才交给 MT。
 */
const QUERY_GLOSSARY: ReadonlyArray<readonly [string, string]> = [
    ['赛博朋克', 'cyberpunk'],
    ['初音未来', 'Hatsune Miku'],
    ['长曝光', 'long exposure'],
    ['黑白', 'black and white'],
    ['水彩', 'watercolor'],
    ['油画', 'oil painting'],
    ['插画', 'illustration'],
    ['动漫', 'anime'],
    ['截图', 'screenshot'],
    ['文档', 'document'],
    ['微距', 'macro'],
    ['极简', 'minimalist'],
    ['复古', 'retro'],
    ['逆光', 'backlit'],
    ['顺光', 'frontlit'],
    ['侧光', 'sidelit'],
    ['人像', 'portrait'],
    ['自拍', 'selfie'],
    ['合影', 'group photo'],
    ['夜景', 'night scene'],
    ['星空', 'starry sky'],
    ['银河', 'milky way'],
    ['日出', 'sunrise'],
    ['日落', 'sunset'],
    ['夕阳', 'sunset'],
    ['黄昏', 'dusk'],
    ['清晨', 'dawn'],
    ['海边', 'beach'],
    ['沙滩', 'beach'],
    ['海洋', 'ocean'],
    ['大海', 'sea'],
    ['湖泊', 'lake'],
    ['雪山', 'snow mountain'],
    ['山脉', 'mountains'],
    ['森林', 'forest'],
    ['樱花', 'cherry blossoms'],
    ['花朵', 'flowers'],
    ['建筑', 'architecture'],
    ['街道', 'street'],
    ['城市', 'city'],
    ['小镇', 'town'],
    ['室内', 'indoor'],
    ['食物', 'food'],
    ['咖啡', 'coffee'],
    ['猫咪', 'cat'],
    ['橘猫', 'orange cat'],
    ['小狗', 'dog'],
    ['汽车', 'car'],
    ['火车', 'train'],
    ['飞机', 'airplane'],
    ['天空', 'sky'],
    ['云朵', 'clouds'],
    ['下雨', 'rain'],
    ['下雪', 'snow'],
    ['宠物', 'pet'],
    ['风景', 'landscape'],
    ['姑娘', 'girl'],
    ['男孩', 'boy'],
]

/**
 * 用术语表贪婪切分查询，返回英文片段与未命中的中文残留。
 *
 * @param text 查询文本
 * @returns 英文词序列与残留片段
 */
function glossaryTranslate(text: string): { words: string[]; rest: string[] } {
    const words: string[] = []
    const rest: string[] = []
    const entries = [...QUERY_GLOSSARY].sort((left, right) => right[0].length - left[0].length)
    let cursor = 0
    let pending = ''
    while (cursor < text.length) {
        const matched = entries.find((entry) => text.startsWith(entry[0], cursor))
        if (matched) {
            if (pending.trim().length > 0) {
                rest.push(pending.trim())
            }
            pending = ''
            words.push(matched[1])
            cursor += matched[0].length
            continue
        }
        pending += text[cursor]
        cursor += 1
    }
    if (pending.trim().length > 0) {
        rest.push(pending.trim())
    }
    return { words, rest }
}

/**
 * 组装术语表与 MT 的最终英文查询。
 *
 * @param text 原始查询
 * @param translateRest 残留片段的翻译函数
 * @returns 英文查询
 */
export async function composeEnglishQuery(
    text: string,
    translateRest: (segment: string) => Promise<string>,
): Promise<string> {
    const { words, rest } = glossaryTranslate(text)
    if (words.length === 0) {
        return translateRest(text)
    }
    const parts = [...words]
    for (const segment of rest) {
        const translated = await translateRest(segment)
        if (translated.length > 0 && !needsTranslation(translated)) {
            parts.push(translated)
        }
    }
    return parts.join(' ')
}

/** 翻译后端优先级：通用小模型优先，专用机器翻译次之。 */
const LLM_MODEL_TIERS = ['qwen3-0.6b', 'qwen3-1.7b'] as const

/** 专用机器翻译模型 ID，作为小模型不可用时的快速兜底。 */
const MT_MODEL_ID = 'mt-mul-en'

/** 通用小模型的系统提示：只输出英文关键词。 */
const LLM_INSTRUCTION =
    'Translate the photo search query into 3 to 6 concise English keywords. ' +
    'Keep camera, lighting and composition terms. Output only the keywords separated by spaces, ' +
    'lowercase, no bullets, no quotes, no explanation.'

/**
 * 构造查询翻译提示，关闭 Qwen3 的思考链。
 *
 * @param query 原始查询
 * @returns 提示文本
 */
export function buildTranslationPrompt(query: string): string {
    return `${LLM_INSTRUCTION}\nQuery: ${query}\nEnglish: /no_think`
}

/**
 * 清洗小模型输出：取最后一行、去引号与解释、压缩空白、丢弃含中文的结果。
 *
 * @param raw 模型原始输出
 * @returns 英文查询，无法清洗时返回空字符串
 */
export function sanitizeEnglishQuery(raw: string): string {
    const lines = raw
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
    let text = lines.length > 0 ? lines[lines.length - 1]! : raw
    text = text.replace(/^(english|translation|keywords)\s*[:：]\s*/i, '')
    text = text.replace(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g, ' ')
    text = text.replace(/["`*]/g, ' ')
    text = text.replace(/^[\s\-•]+/, '')
    text = text.replace(/\s+-\s+/g, ' ')
    text = text.replace(/\s+/g, ' ').trim()
    text = text.replace(/[.,;:!?]+$/, '')
    if (text.length === 0) {
        return ''
    }
    const words = text.split(' ').slice(0, 12)
    return words.join(' ').toLowerCase()
}

/**
 * 创建基于通用小模型的查询翻译器。
 *
 * @param modelDir 本地模型目录
 * @param device 推理设备
 * @returns 查询翻译器
 * @throws {AppError} 模型目录缺失或管道不可用时抛出
 */
async function createLlmQueryTranslator(
    modelDir: string,
    device = 'cpu',
): Promise<QueryTranslator> {
    if (!existsSync(modelDir)) {
        throw new AppError('CONFLICT', '未安装查询翻译小模型')
    }
    const transformers = await import('@huggingface/transformers')
    const generator = (await transformers.pipeline('text-generation', modelDir, {
        dtype: 'q8',
        device: device as never,
        local_files_only: true,
    })) as unknown as (
        prompt: string,
        options?: Record<string, unknown>,
    ) => Promise<Array<{ generated_text?: unknown }>>

    return {
        kind: 'llm',
        translate: async (text) => {
            const prompt = buildTranslationPrompt(text)
            const output = await generator(prompt, {
                max_new_tokens: 24,
                do_sample: false,
                return_full_text: false,
            })
            const first = output[0]?.generated_text
            const raw = typeof first === 'string' ? first : ''
            const cleaned = sanitizeEnglishQuery(raw)
            return cleaned.length > 0 && !needsTranslation(cleaned) ? cleaned : ''
        },
        dispose: () => undefined,
    }
}

/**
 * 创建查询翻译器；模型缺失时抛错，由调用方降级。
 *
 * @param modelDir 本地翻译模型目录
 * @param device 推理设备，默认 cpu
 * @returns 查询翻译器
 * @throws {AppError} 模型目录缺失或管道不可用时抛出
 */
async function createQueryTranslator(modelDir: string, device = 'cpu'): Promise<QueryTranslator> {
    if (!existsSync(modelDir)) {
        throw new AppError('CONFLICT', '未安装翻译模型')
    }
    const transformers = await import('@huggingface/transformers')
    const runner = (await transformers.pipeline('translation', modelDir, {
        dtype: 'q8',
        device: device as never,
        local_files_only: true,
    })) as unknown as (
        text: string,
        options?: Record<string, unknown>,
    ) => Promise<Array<{ translation_text?: unknown }> | { translation_text?: unknown }>

    return {
        kind: 'mt',
        translate: async (text) => {
            const raw = await runner(text, { max_new_tokens: MAX_NEW_TOKENS })
            const first = Array.isArray(raw) ? raw[0] : raw
            const value = first?.translation_text
            return typeof value === 'string' ? value.trim() : ''
        },
        dispose: () => undefined,
    }
}

/**
 * 按优先级挑选已完整安装的翻译模型。
 *
 * @param dataDir 数据目录
 * @returns 模型 ID 与目录，全部未安装时返回 null
 */
function pickInstalledTranslationModel(
    dataDir: string,
    preferLlm = true,
    preferredTier: string = 'qwen3-0.6b',
): { id: string; modelDir: string } | null {
    const root = modelDirectory(dataDir)
    const manifest = readModelCatalog(dataDir)
    // 首选用户挡位，其次其余小模型挡位，最后退回专用机器翻译。
    const candidates: string[] = preferLlm
        ? [preferredTier, ...LLM_MODEL_TIERS.filter((tier) => tier !== preferredTier), MT_MODEL_ID]
        : [MT_MODEL_ID]
    for (const id of candidates) {
        const model = manifest.models.find((item) => item.id === id)
        if (!model || model.files.length === 0) {
            continue
        }
        const installed = model.files.every((file) => existsSync(join(root, file.filename)))
        if (installed) {
            return { id, modelDir: join(root, model.id) }
        }
    }
    return null
}

const translatorCache = new Map<string, Promise<QueryTranslator>>()

/**
 * 按数据目录与设备复用查询翻译器。
 *
 * @param dataDir 数据目录
 * @param device 推理设备
 * @returns 查询翻译器
 * @throws {AppError} 未安装翻译模型时抛出
 */
export function getQueryTranslator(
    dataDir: string,
    device: string,
    preferLlm = true,
    preferredTier = 'qwen3-0.6b',
): Promise<QueryTranslator> {
    const key = `${dataDir}::${device}::${preferLlm ? preferredTier : 'mt'}`
    const cached = translatorCache.get(key)
    if (cached) {
        return cached
    }
    const selected = pickInstalledTranslationModel(dataDir, preferLlm, preferredTier)
    if (!selected) {
        throw new AppError('CONFLICT', '未安装翻译模型')
    }
    // 因果 LM 档位（0.6b 与 1.7b）都走 LLM 查询翻译；此前只认 0.6b，1.7b 被误当 MT 去建
    // transformer translation pipeline 加载失败，搜索静默回退术语表（ENG-09）。
    const isLlmTier = (LLM_MODEL_TIERS as readonly string[]).includes(selected.id)
    const created = isLlmTier
        ? createLlmQueryTranslator(selected.modelDir, device)
        : createQueryTranslator(selected.modelDir, device)
    translatorCache.set(key, created)
    created.catch(() => translatorCache.delete(key))
    return created
}
