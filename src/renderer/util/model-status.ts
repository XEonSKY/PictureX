import { computed, ref } from 'vue'
import { listModels } from './api/ai'
import { defineStore } from './store'

/** 模型安装状态 store：查看器工具条据此决定是否显示 AI 打标入口。 */
const modelStatusStore = defineStore(
    'model.status',
    () => ({
        /** 模型状态是否已成功读取。 */
        loaded: ref(false),
        /** 是否安装了可用的打标模型（零样本或生成式描述）。 */
        taggerReady: ref(false),
        /** 是否安装了翻译模型。 */
        translatorReady: ref(false),
    }),
    {
        reset: (state) => {
            state.loaded.value = false
            state.taggerReady.value = false
            state.translatorReady.value = false
        },
    },
)
const { loaded, taggerReady, translatorReady } = modelStatusStore

/** 正在进行的读取请求，供并发调用复用。 */
let inflight: Promise<void> | null = null

/**
 * 读取模型安装状态并缓存。
 *
 * 查看器工具条据此决定是否显示 AI 打标入口；只读取一次，失败时保持未安装状态。
 *
 * @returns 读取完成的 Promise
 */
export function ensureModelStatus(): Promise<void> {
    if (loaded.value) {
        return Promise.resolve()
    }
    if (inflight) {
        return inflight
    }
    inflight = listModels()
        .then((list) => {
            taggerReady.value = list.items.some(
                (model) =>
                    model.installed && (model.kind === 'zero-shot' || model.kind === 'generative'),
            )
            translatorReady.value = list.items.some(
                (model) => model.installed && model.kind === 'translation',
            )
            loaded.value = true
        })
        .catch(() => {
            // 引擎未就绪或读取失败时按未安装处理，不阻塞查看器。
            loaded.value = false
        })
        .finally(() => {
            inflight = null
        })
    return inflight
}

/**
 * 使模型状态缓存失效，模型安装或删除后调用。
 *
 * @returns 无
 */
export function invalidateModelStatus(): void {
    loaded.value = false
    taggerReady.value = false
    translatorReady.value = false
}

/** 模型可用性组合式：只读状态与主动刷新。 */
export function useModelStatus() {
    return {
        taggerReady: computed(() => taggerReady.value),
        translatorReady: computed(() => translatorReady.value),
        refresh: async (): Promise<void> => {
            invalidateModelStatus()
            await ensureModelStatus()
        },
    }
}
