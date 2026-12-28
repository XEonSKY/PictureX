import { computed, ref, watch, type ComputedRef, type Ref } from 'vue'

/** 已解码地址上限；只存字符串，两万条也不会成为内存问题。 */
const decodedLimit = 20000

/** 模块级已解码地址集合：虚拟列表卸载后重建瓦片时不重复淡入。 */
const decodedSources = new Set<string>()

/**
 * 在换档/上屏前等待浏览器完成图片解码，避免只触发 load 后仍占用主线程解码。
 *
 * @param target 图片元素或带 decode 的最小接口；不支持时直接视为成功
 * @returns 解码成功为 true
 */
export async function decodeImageElement(
    target: { decode?: () => Promise<void> } | null | undefined,
): Promise<boolean> {
    if (!target || typeof target.decode !== 'function') {
        return true
    }
    try {
        await target.decode()
        return true
    } catch {
        return false
    }
}

/**
 * 记录一张图已解码。
 *
 * @param src 图片地址
 * @returns 无
 */
function rememberDecoded(src: string): void {
    if (decodedSources.has(src)) {
        decodedSources.delete(src)
    }
    // LRU 淘汰最久未访问的一条，避免满 2 万条时整体清空导致整屏重复淡入/解码。
    while (decodedSources.size >= decodedLimit) {
        const oldest = decodedSources.values().next().value
        if (oldest === undefined) {
            break
        }
        decodedSources.delete(oldest)
    }
    decodedSources.add(src)
}

/** 稳定上屏的图片状态。 */
export interface StableImage {
    /** 正在显示的地址 */
    readonly current: Ref<string | null>
    /** 后台预加载中的新地址 */
    readonly pending: Ref<string | null>
    /** 当前图是否已解码 */
    readonly loaded: Ref<boolean>
    /** 是否加载失败 */
    readonly failed: Ref<boolean>
    /** 是否处于等待态：仍在解码或地址尚未就绪 */
    readonly waiting: ComputedRef<boolean>
    /** 最近一次上屏是否为新解码，宿主可据此播放一次进入动画 */
    readonly revealed: Ref<boolean>
    /** 标记解码完成 */
    readonly onLoad: (src: string | null) => void
    /** 标记加载失败；高分辨率换档失败时保留旧图 */
    readonly onError: (src: string | null) => void
    /** 清除进入动画标记，避免同一实例重复播放 */
    readonly acknowledgeReveal: () => void
    /** 瞬时失败后重置状态，让同一地址重新发起加载 */
    readonly retry: () => void
}

/**
 * 双缓冲图片上屏。
 *
 * 换档时父级会给新地址，直接把新地址塞进 <img> 会让浏览器清空画面再解码，
 * 表现为整屏白闪；这里让旧图继续显示，新图在后台解码完成后再顶替。
 * 已解码集合放在模块级，虚拟列表重建时能直接命中，不再淡入一次。
 *
 * @param source 当前请求显示的地址
 * @returns 当前/预加载地址与加载回调
 */
export function useStableImage(source: () => string | null): StableImage {
    const current = ref<string | null>(source())
    const pending = ref<string | null>(null)
    const loaded = ref(current.value !== null && decodedSources.has(current.value))
    const failed = ref(false)
    const waiting = computed(() => !failed.value && (!loaded.value || current.value === null))
    /** 本次上屏是否为新解码，供宿主播放一次淡入。 */
    const revealed = ref(false)

    watch(source, (next) => {
        failed.value = false
        if (next === current.value) {
            // 地址回到当前图：后台那张已被放弃，清掉预加载层。
            pending.value = null
            return
        }
        if (next === null) {
            current.value = null
            pending.value = null
            loaded.value = false
            revealed.value = false
            return
        }
        if (decodedSources.has(next)) {
            current.value = next
            pending.value = null
            loaded.value = true
            revealed.value = false
            return
        }
        if (current.value === null) {
            current.value = next
            loaded.value = false
            revealed.value = false
            return
        }
        pending.value = next
    })

    /**
     * 标记解码完成。
     *
     * @param src 完成的地址
     * @returns 无
     */
    function onLoad(src: string | null): void {
        const fresh = src !== null && !decodedSources.has(src)
        if (src !== null) {
            rememberDecoded(src)
        }
        if (src === pending.value) {
            current.value = src
            pending.value = null
        }
        if (fresh) {
            revealed.value = true
        }
        loaded.value = current.value !== null
    }

    /**
     * 清除进入动画标记；动画结束后调用，避免同一实例重渲染时再播一次。
     *
     * @returns 无
     */
    function acknowledgeReveal(): void {
        revealed.value = false
    }

    /**
     * 重置失败与解码状态，供宿主在瞬时错误后重试同一地址。
     *
     * @returns 无
     */
    function retry(): void {
        failed.value = false
        loaded.value = false
        revealed.value = false
    }

    /**
     * 标记加载失败；高分辨率换档失败时保留旧图，不退回空白。
     *
     * @param src 失败的地址
     * @returns 无
     */
    function onError(src: string | null): void {
        if (src !== null && src === pending.value) {
            pending.value = null
            return
        }
        failed.value = true
    }

    return {
        current,
        pending,
        loaded,
        failed,
        waiting,
        revealed,
        onLoad,
        onError,
        acknowledgeReveal,
        retry,
    }
}
