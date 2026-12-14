import { huggingFaceUrl } from '@picturex/core/net/mirror'
import type { ModelEntry, ModelFile, ModelManifest } from './manifest'

/**
 * 创建一个模型文件条目。
 *
 * @param modelId 模型 ID，同时作为本地子目录
 * @param repo Hugging Face 仓库
 * @param path 仓库内路径
 * @param size 已知文件字节数，未知时传 0
 * @returns 文件条目
 */
function file(modelId: string, repo: string, path: string, size = 0): ModelFile {
    return {
        id: path.replaceAll('/', '-'),
        filename: `${modelId}/${path}`,
        size,
        sha256: '',
        url: huggingFaceUrl(repo, path),
        repo,
        path,
    }
}

/**
 * 生成内置受支持模型目录。
 *
 * 大小与摘要留空：下载时按响应头计算进度，跳过 SHA-256 校验；
 * 本地 `manifest.json` 可按模型 ID 覆盖这些条目。
 *
 * @returns 内置模型列表
 */
export function builtInModels(): ModelEntry[] {
    return [
        {
            id: 'clip-zero-shot',
            name: 'CLIP ViT-B/32（零样本标签）',
            kind: 'zero-shot',
            version: '1',
            device: 'auto',
            files: [
                file('clip-zero-shot', 'Xenova/clip-vit-base-patch32', 'config.json'),
                file('clip-zero-shot', 'Xenova/clip-vit-base-patch32', 'preprocessor_config.json'),
                file('clip-zero-shot', 'Xenova/clip-vit-base-patch32', 'tokenizer.json'),
                file('clip-zero-shot', 'Xenova/clip-vit-base-patch32', 'tokenizer_config.json'),
                file('clip-zero-shot', 'Xenova/clip-vit-base-patch32', 'special_tokens_map.json'),
                file(
                    'clip-zero-shot',
                    'Xenova/clip-vit-base-patch32',
                    'onnx/model_quantized.onnx',
                    153_695_702,
                ),
            ],
        },
        {
            id: 'vit-gpt2-caption',
            name: 'ViT-GPT2（生成式描述）',
            kind: 'generative',
            version: '1',
            device: 'auto',
            files: [
                file('vit-gpt2-caption', 'Xenova/vit-gpt2-image-captioning', 'config.json'),
                file(
                    'vit-gpt2-caption',
                    'Xenova/vit-gpt2-image-captioning',
                    'generation_config.json',
                ),
                file(
                    'vit-gpt2-caption',
                    'Xenova/vit-gpt2-image-captioning',
                    'preprocessor_config.json',
                ),
                file('vit-gpt2-caption', 'Xenova/vit-gpt2-image-captioning', 'tokenizer.json'),
                file(
                    'vit-gpt2-caption',
                    'Xenova/vit-gpt2-image-captioning',
                    'tokenizer_config.json',
                ),
                file(
                    'vit-gpt2-caption',
                    'Xenova/vit-gpt2-image-captioning',
                    'special_tokens_map.json',
                ),
                file(
                    'vit-gpt2-caption',
                    'Xenova/vit-gpt2-image-captioning',
                    'onnx/encoder_model_quantized.onnx',
                    87_453_213,
                ),
                file(
                    'vit-gpt2-caption',
                    'Xenova/vit-gpt2-image-captioning',
                    'onnx/decoder_model_merged_quantized.onnx',
                    158_599_996,
                ),
            ],
        },
        {
            id: 'mt-mul-en',
            name: '多语种翻译（查询译英）',
            kind: 'translation',
            version: '1',
            device: 'auto',
            files: [
                file('mt-mul-en', 'Xenova/opus-mt-mul-en', 'config.json'),
                file('mt-mul-en', 'Xenova/opus-mt-mul-en', 'generation_config.json'),
                file('mt-mul-en', 'Xenova/opus-mt-mul-en', 'tokenizer.json'),
                file('mt-mul-en', 'Xenova/opus-mt-mul-en', 'tokenizer_config.json'),
                file('mt-mul-en', 'Xenova/opus-mt-mul-en', 'special_tokens_map.json'),
                file('mt-mul-en', 'Xenova/opus-mt-mul-en', 'source.spm'),
                file('mt-mul-en', 'Xenova/opus-mt-mul-en', 'target.spm'),
                file('mt-mul-en', 'Xenova/opus-mt-mul-en', 'vocab.json'),
                file(
                    'mt-mul-en',
                    'Xenova/opus-mt-mul-en',
                    'onnx/encoder_model_quantized.onnx',
                    52_428_800,
                ),
                file(
                    'mt-mul-en',
                    'Xenova/opus-mt-mul-en',
                    'onnx/decoder_model_merged_quantized.onnx',
                    59_768_832,
                ),
            ],
        },
        {
            id: 'qwen3-0.6b',
            name: 'Qwen3 0.6B（查询译英小模型）',
            kind: 'translation',
            version: '1',
            device: 'auto',
            files: [
                file('qwen3-0.6b', 'onnx-community/Qwen3-0.6B-ONNX', 'config.json'),
                file('qwen3-0.6b', 'onnx-community/Qwen3-0.6B-ONNX', 'generation_config.json'),
                file('qwen3-0.6b', 'onnx-community/Qwen3-0.6B-ONNX', 'tokenizer.json'),
                file('qwen3-0.6b', 'onnx-community/Qwen3-0.6B-ONNX', 'tokenizer_config.json'),
                file('qwen3-0.6b', 'onnx-community/Qwen3-0.6B-ONNX', 'vocab.json'),
                file('qwen3-0.6b', 'onnx-community/Qwen3-0.6B-ONNX', 'merges.txt'),
                file('qwen3-0.6b', 'onnx-community/Qwen3-0.6B-ONNX', 'added_tokens.json'),
                file('qwen3-0.6b', 'onnx-community/Qwen3-0.6B-ONNX', 'special_tokens_map.json'),
                file(
                    'qwen3-0.6b',
                    'onnx-community/Qwen3-0.6B-ONNX',
                    'onnx/model_quantized.onnx',
                    617_611_264,
                ),
            ],
        },
        {
            id: 'qwen3-1.7b',
            name: 'Qwen3 1.7B（查询译英高质量挡）',
            kind: 'translation',
            version: '1',
            device: 'auto',
            files: [
                file('qwen3-1.7b', 'onnx-community/Qwen3-1.7B-ONNX', 'config.json'),
                file('qwen3-1.7b', 'onnx-community/Qwen3-1.7B-ONNX', 'generation_config.json'),
                file('qwen3-1.7b', 'onnx-community/Qwen3-1.7B-ONNX', 'tokenizer.json'),
                file('qwen3-1.7b', 'onnx-community/Qwen3-1.7B-ONNX', 'tokenizer_config.json'),
                file('qwen3-1.7b', 'onnx-community/Qwen3-1.7B-ONNX', 'vocab.json'),
                file('qwen3-1.7b', 'onnx-community/Qwen3-1.7B-ONNX', 'merges.txt'),
                file('qwen3-1.7b', 'onnx-community/Qwen3-1.7B-ONNX', 'added_tokens.json'),
                file('qwen3-1.7b', 'onnx-community/Qwen3-1.7B-ONNX', 'special_tokens_map.json'),
                file(
                    'qwen3-1.7b',
                    'onnx-community/Qwen3-1.7B-ONNX',
                    'onnx/model_quantized.onnx',
                    1_741_738_639,
                ),
            ],
        },
    ]
}

/**
 * 生成内置模型清单。
 *
 * @returns 内置清单
 */
export function getBuiltInManifest(): ModelManifest {
    return { version: 2, models: builtInModels() }
}

/**
 * 合并本地清单与内置清单。
 *
 * 同 ID 时本地条目优先，顺序保持内置条目在前、本地新增在后。
 *
 * @param builtIn 内置清单
 * @param local 本地清单，可为空
 * @returns 合并后的清单
 */
export function mergeModelManifests(
    builtIn: ModelManifest,
    local: ModelManifest | null,
): ModelManifest {
    if (!local) {
        return builtIn
    }
    const overrides = new Map(local.models.map((model) => [model.id, model]))
    const models = builtIn.models.map((model) => overrides.get(model.id) ?? model)
    for (const model of local.models) {
        if (!builtIn.models.some((item) => item.id === model.id)) {
            models.push(model)
        }
    }
    return { version: 2, models }
}
