import { computed, ref, type ComputedRef } from 'vue'
import { createResource, invalidateResource } from '@picturex/renderer/lib/resource'

/** 由资源缓存承载的刷新信号。 */
export interface PixivRevisionSignal {
    /** 只读代次：每次刷新递增 */
    revision: ComputedRef<number>
    /** 递增代次并让缓存失效 */
    bump: () => void
}

/**
 * 创建一个由资源缓存承载的刷新信号。
 *
 * 列表面板仍按数值 revision 监听，但计数不再散落成 `ref(0)`：
 * 刷新时先递增代次，再让缓存失效，读取统一走 lib/resource 的缓存与失效机制。
 *
 * @param key 资源键，按 `pixiv.<领域>.revision` 命名
 * @returns 只读代次与刷新方法
 */
export function createPixivRevisionSignal(key: string): PixivRevisionSignal {
    const generation = ref(0)
    const resource = createResource<number>(key, async () => generation.value)
    // 先填一次缓存，后续 invalidate 才能把 data 从有值变回 null，代次变化才对监听方可见。
    void resource.ensure()
    generation.value = resource.data.value ?? 0
    const revision = computed<number>(() => resource.data.value ?? generation.value)
    return {
        revision,
        bump: () => {
            generation.value += 1
            invalidateResource(key)
            void resource.ensure()
        },
    }
}
