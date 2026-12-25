import { getCurrentScope, onScopeDispose, ref, type Ref } from 'vue'
import { describeIpcError } from './ipc-error'
import { defineStore } from './store'

/** 一次异步读取的缓存状态。 */
export interface Resource<T> {
    /** 最近一次成功的数据；失效后仍保留旧值用于占位 */
    data: Ref<T | null>
    /** 是否正在读取 */
    loading: Ref<boolean>
    /** 最近一次错误 */
    error: Ref<string | null>
    /** 是否已有可用数据 */
    loaded: () => boolean
    /**
     * 确保数据可用。
     *
     * 已有缓存且未要求强制刷新时直接返回；并发调用共享同一个请求。
     *
     * @param options force 强制重新读取
     * @returns 数据；读取失败时为 null
     */
    ensure: (options?: { force?: boolean }) => Promise<T | null>
    /** 标记失效，下一次 ensure 重新读取；保留旧值用于占位 */
    invalidate: () => void
    /** 清空数据与状态；用于切换数据目录等需要彻底重置的场景 */
    reset: () => void
}

/** 资源注册表 store：按 key 复用与失效。 */
const resourceRegistryStore = defineStore(
    'resource.registry',
    () => ({
        /** 按 key 复用的资源实例。 */
        entries: new Map<string, Resource<unknown>>(),
    }),
    {
        reset: (state) => {
            for (const entry of state.entries.values()) {
                entry.invalidate()
            }
            state.entries.clear()
        },
    },
)
const registry = resourceRegistryStore.entries

/**
 * 创建（或复用）一个缓存资源。
 *
 * 同一个 key 重复创建时返回同一个实例，避免多处分头缓存同一份数据。
 *
 * 在组件 setup 内创建的资源随组件卸载自动注销：闭包里捕获的组件状态
 * 不再泄漏给后续同名 key 的调用方（P1 竞态），下一次创建会拿到全新实例。
 *
 * @param key 全局唯一的资源键，建议用 `domain.name`
 * @param fetcher 实际读取函数；收到取消信号（失效时中止在途请求）
 * @returns 缓存资源
 */
export function createResource<T>(
    key: string,
    fetcher: (signal: AbortSignal) => Promise<T>,
): Resource<T> {
    const existing = registry.get(key)
    if (existing) {
        return existing as Resource<T>
    }

    const data = ref<T | null>(null) as Ref<T | null>
    const loading = ref(false)
    const error = ref<string | null>(null)
    let loaded = false
    let pending: Promise<T | null> | null = null
    let generation = 0
    let abortController: AbortController | null = null

    const ensure = async (options: { force?: boolean } = {}): Promise<T | null> => {
        if (loaded && options.force !== true) {
            return data.value
        }
        if (pending) {
            return pending
        }
        const current = generation
        const controller = new AbortController()
        abortController = controller
        loading.value = true
        error.value = null
        /** 本次请求的句柄；只有它仍是 `pending` 时才允许在收尾时清空。 */
        let self: Promise<T | null> | null = null
        self = (async () => {
            try {
                const value = await fetcher(controller.signal)
                // 读取期间被失效：结果已经过期，丢弃而不是覆盖新状态。
                if (current !== generation) {
                    return data.value
                }
                data.value = value
                loaded = true
                return value
            } catch (caught) {
                if (current === generation) {
                    error.value = describeIpcError(caught, '') || null
                }
                return null
            } finally {
                if (current === generation) {
                    loading.value = false
                }
                // 失效后可能已经发出了新请求，不能把它清掉，否则会重复请求或卡住 loading。
                if (pending === self) {
                    pending = null
                }
                if (abortController === controller) {
                    abortController = null
                }
            }
        })()
        pending = self
        return self
    }

    const invalidate = (): void => {
        loaded = false
        generation += 1
        error.value = null
        abortController?.abort()
        abortController = null
        if (pending) {
            pending = null
            loading.value = false
        }
    }

    /** 彻底重置：在失效基础上丢弃旧值，避免切换数据源时短暂显示上一个数据源的内容。 */
    const reset = (): void => {
        invalidate()
        data.value = null
    }

    const resource: Resource<T> = {
        data,
        loading,
        error,
        loaded: () => loaded,
        ensure,
        invalidate,
        reset,
    }
    registry.set(key, resource as Resource<unknown>)
    // 组件作用域内创建的资源随作用域销毁注销，防止过期闭包被后续调用方复用。
    if (getCurrentScope()) {
        onScopeDispose(() => {
            if (registry.get(key) === (resource as Resource<unknown>)) {
                registry.delete(key)
            }
        })
    }
    return resource
}

/**
 * 失效单个资源。
 *
 * @param key 资源键
 * @returns 无
 */
export function invalidateResource(key: string): void {
    registry.get(key)?.invalidate()
}

/**
 * 失效一组资源。
 *
 * @param prefix 资源键前缀，例如 `library.`
 * @returns 无
 */
export function invalidateResources(prefix: string): void {
    for (const [key, entry] of registry) {
        if (key.startsWith(prefix)) {
            entry.invalidate()
        }
    }
}
