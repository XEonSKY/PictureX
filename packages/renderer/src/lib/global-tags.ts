import { computed, type Ref } from 'vue'
import type { GlobalTag } from '@picturex/contracts'
import { listGlobalTags } from './engine'
import { createResource } from './resource'

/** 图库标签页与启动预取共用的首屏条数。 */
export const GLOBAL_TAGS_PAGE_SIZE = 512

/** 首屏标签页：交给通用资源层做缓存、并发去重与失效。 */
const page = createResource('library.tags.firstPage', () =>
    listGlobalTags({ limit: GLOBAL_TAGS_PAGE_SIZE }),
)

/** 全局标签缓存。 */
const items = computed<GlobalTag[]>(() => page.data.value?.items ?? [])

/** 缓存首屏的标签总数。 */
const total = computed<number>(() => page.data.value?.total ?? 0)

/** 缓存首屏的下一页游标；为 null 表示没有更多。 */
const nextCursor = computed<string | null>(() => page.data.value?.nextCursor ?? null)

/** 是否正在加载。 */
const loading = page.loading

/** 最近一次加载错误。 */
const error = page.error

/**
 * 确保全局标签已缓存。
 * @param force 是否强制重新拉取
 * @returns 加载完成
 */
export async function ensureGlobalTags(force = false): Promise<void> {
    await page.ensure({ force })
}

/** 标记缓存失效，下次读取时重新拉取。 */
export function invalidateGlobalTags(): void {
    page.invalidate()
}

/**
 * 读取全局标签缓存。
 * @returns 响应式缓存与加载状态
 */
export function useGlobalTags(): {
    items: Ref<GlobalTag[]>
    loading: Ref<boolean>
    error: Ref<string | null>
} {
    return { items, loading, error }
}

/**
 * 读取缓存的首屏分页快照。
 *
 * 图库标签页在启动预取完成后先用这份快照渲染，再静默刷新，避免切页先看到空白。
 *
 * @returns 标签、总数、下一页游标与加载状态
 */
export function useGlobalTagPage(): {
    items: Ref<GlobalTag[]>
    total: Ref<number>
    nextCursor: Ref<string | null>
    loaded: () => boolean
    loading: Ref<boolean>
} {
    return { items, total, nextCursor, loaded: () => page.loaded(), loading }
}
