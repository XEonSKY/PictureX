import { ref, type Ref } from 'vue'

/** Pixiv 资料读取参数。 */
export interface PixivProfileOptions<T> {
    /** 读取资料；失败时抛出 */
    readonly load: () => Promise<T>
    /** 失败后的兜底读取；返回 null 表示没有兜底 */
    readonly fallback?: () => Promise<T | null>
    /** 把异常收敛成可读文案；缺省时静默（用于非页面主体的信息卡） */
    readonly describeError?: (caught: unknown) => string
    /** 是否启用；禁用时清空资料（如未登录） */
    readonly enabled?: () => boolean
}

/** Pixiv 资料读取状态。 */
export interface PixivProfile<T> {
    /** 资料；失败且无兜底时为 null */
    readonly profile: Ref<T | null>
    /** 是否在读取 */
    readonly loading: Ref<boolean>
    /** 失败原因；静默失败时恒为 null */
    readonly error: Ref<string | null>
    /** 重新读取；并发调用只采纳最后一次结果 */
    readonly reload: () => Promise<void>
}

/**
 * Pixiv 资料读取。
 *
 * 作者卡与账号卡共用同一套时序：换键或换作品时旧请求作废，
 * 失败先记录原因再尝试本地兜底，读取中状态在最后一次请求结束时统一收尾。
 *
 * @param options 读取、兜底与错误文案
 * @returns 资料、加载态、错误与重新读取
 */
export function usePixivProfile<T>(options: PixivProfileOptions<T>): PixivProfile<T> {
    const profile = ref<T | null>(null) as Ref<T | null>
    const loading = ref(false)
    const error = ref<string | null>(null)

    let token = 0

    /** 重新读取资料。 */
    async function reload(): Promise<void> {
        const current = ++token
        profile.value = null
        error.value = null
        if (options.enabled && !options.enabled()) {
            loading.value = false
            return
        }
        loading.value = true
        try {
            const detail = await options.load()
            if (current !== token) {
                return
            }
            profile.value = detail
        } catch (caught) {
            if (current !== token) {
                return
            }
            if (options.describeError) {
                error.value = options.describeError(caught)
            }
            if (options.fallback) {
                try {
                    const local = await options.fallback()
                    if (current === token) {
                        profile.value = local
                    }
                } catch {
                    if (current === token) {
                        profile.value = null
                    }
                }
            }
        } finally {
            if (current === token) {
                loading.value = false
            }
        }
    }

    return { profile, loading, error, reload }
}
