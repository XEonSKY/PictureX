import type { PixivImagePhase, PixivImageUsage } from '../../contracts'
import { getCurrentInstance, nextTick, onMounted, onScopeDispose, ref, watch, type Ref } from 'vue'
import {
    cachedPixivImageUrl,
    forgetPixivImageFailure,
    isPixivImageFailed,
    loadPixivImageUrl,
    pixivImagePhase,
    pixivImageSpeed,
    subscribePixivImagePhase,
} from './pixiv-images'

/**
 * 进度环可见阶段：idle 不画环，done 尚未淡出，其余是取图过程。
 *
 * 引擎契约的六相位里 `queued` 由调用方是否进入视口表达，`done` 与 `failed`
 * 收敛成终态；这里补齐组件自身解码与淡出所需的 idle / done。
 */
type PixivThumbPhase = 'idle' | PixivImagePhase | 'done'

/** 进度环的视觉状态：进行中、完成、失败。 */
export type PixivThumbStatus = 'loading' | 'success' | 'error'

/** 进度环淡出时长，与样式里的过渡保持一致。 */
const PIXIV_THUMB_FADE_MS = 300

/** 组件属性。 */
export interface UsePixivThumbOptions {
    /** 本地已有图片地址（pxasset / data URL）；有值时完全不联网，环直接隐藏 */
    localUrl?: () => string | null | undefined
    /** 上游图片原始地址，必须经引擎代理 */
    remoteUrl: () => string | null | undefined
    /** 缓存分区：缩略图走 thumb，头像走 avatar */
    usage?: () => PixivImageUsage
    /** 是否立即解析，跳过视口懒加载 */
    eager?: () => boolean
    /** 视口观察的根节点；未进入视口前保持 idle，不画环 */
    root?: () => HTMLElement | null
}

/** 组合式函数返回值。 */
export interface UsePixivThumbResult {
    /** 可展示地址；解析中或失败时为 null */
    src: Ref<string | null>
    /** 当前阶段 */
    phase: Ref<PixivThumbPhase>
    /** 进度环状态 */
    status: Ref<PixivThumbStatus>
    /** 0..1 的真实进度；引擎尚未给出可信长度时为 null（环走不确定态） */
    progress: Ref<number | null>
    /** 平滑后的下载速度（字节/秒）；只在收到字节事件后存在 */
    speed: Ref<number | null>
    /** 是否显示进度环 */
    ringVisible: Ref<boolean>
    /** 失败原因（已脱敏） */
    error: Ref<string | null>
    /** 图片解码完成，用于淡入 */
    loaded: Ref<boolean>
    /** 开始解析（进入视口或 eager 时由组件调用） */
    activate: () => void
    /** 图片 onload */
    onLoad: () => void
    /** 图片 onerror */
    onError: () => void
    /** 失败后重试：清掉失败黑名单并强制重取 */
    retry: () => void
}

/** 共享视口观察器：几百张卡片共用一个 IntersectionObserver，避免每个瓦片各建一个。 */
let visibilityObserver: IntersectionObserver | null = null

/** 元素到一次性回调的映射。 */
const visibilityCallbacks = new WeakMap<Element, () => void>()

/**
 * 视口懒加载：进入视口前保持 idle，避免长列表一次性打满代理请求。
 *
 * 所有卡片共用同一个观察器；元素进入视口后自动退订并执行一次回调。
 *
 * @param element 观察的根节点
 * @param callback 进入视口时触发一次
 * @returns 停止观察函数
 */
export function observeOnce(element: HTMLElement, callback: () => void): () => void {
    if (typeof IntersectionObserver !== 'function') {
        callback()
        return () => {}
    }
    if (visibilityObserver === null) {
        visibilityObserver = new IntersectionObserver(
            (entries) => {
                for (const entry of entries) {
                    if (!entry.isIntersecting) {
                        continue
                    }
                    const run = visibilityCallbacks.get(entry.target)
                    if (!run) {
                        continue
                    }
                    visibilityCallbacks.delete(entry.target)
                    visibilityObserver?.unobserve(entry.target)
                    run()
                }
            },
            { rootMargin: '320px' },
        )
    }
    visibilityCallbacks.set(element, callback)
    visibilityObserver.observe(element)
    return () => {
        visibilityCallbacks.delete(element)
        visibilityObserver?.unobserve(element)
    }
}

/**
 * 单张 Pixiv 在线图的取图状态：阶段、进度、成功与失败重试。
 *
 * 组件只负责画图与画环，所有「什么时候联网、联网到哪一步」都在这里：
 * 本地已有图直接成功；上游图进入视口后按 queued → resolving → fetching →
 * decoding → done 推进，失败进黑名单并给出重试入口。进度只来自引擎事件，
 * 绝不用定时器凑百分比。
 *
 * @param options 地址来源、缓存分区与懒加载配置
 * @returns 地址、阶段、进度与回调
 */
export function usePixivThumb(options: UsePixivThumbOptions): UsePixivThumbResult {
    const src = ref<string | null>(null)
    const phase = ref<PixivThumbPhase>('idle')
    const status = ref<PixivThumbStatus>('loading')
    const progress = ref<number | null>(null)
    const speed = ref<number | null>(null)
    const ringVisible = ref(false)
    const error = ref<string | null>(null)
    const loaded = ref(false)

    /** 当前展示的是不是本地图；本地图加载失败时要改走上游代理。 */
    let srcFromLocal = false
    /** 本地图已在本次挂载内失败过，后续解析跳过它。 */
    let localRejected = false
    /** 当前订阅的地址，切换地址时要退订。 */
    let unsubscribe: (() => void) | null = null
    /** 停止视口观察。 */
    let stopObserve: (() => void) | null = null
    /** 淡出计时器。 */
    let fadeTimer: ReturnType<typeof setTimeout> | undefined
    /** 解析令牌：地址切换后丢弃过期结果。 */
    let token = 0
    /** 上一次已解析的地址键：两个地址都没变时不做任何动作。 */
    let lastKey: string | null = null
    /** 是否已经挂载：挂载前不观察视口，避免 root 为空时一次性解析全量。 */
    let mounted = false
    /** 等待 root 渲染的帧句柄。 */
    let activationFrame: number | ReturnType<typeof setTimeout> | null = null
    /** 组件作用域是否已销毁。 */
    let disposed = false

    /** 取消等待 root 的下一帧回调。 */
    function cancelActivationFrame(): void {
        if (activationFrame === null) {
            return
        }
        if (typeof activationFrame === 'number' && typeof cancelAnimationFrame === 'function') {
            cancelAnimationFrame(activationFrame)
        } else {
            clearTimeout(activationFrame as ReturnType<typeof setTimeout>)
        }
        activationFrame = null
    }

    /**
     * 读取当前地址键。
     *
     * 分别取两个字符串再拼接，不返回新数组：数组每次都是新引用，
     * 会让 watch 在无关更新时也重跑并清空已解码的图片。
     *
     * @returns 稳定地址键
     */
    function addressKey(): string {
        return `${options.localUrl?.() ?? ''}\u0000${options.remoteUrl?.() ?? ''}`
    }

    /** 清掉淡出计时器。 */
    function clearFade(): void {
        if (fadeTimer !== undefined) {
            globalThis.clearTimeout(fadeTimer)
            fadeTimer = undefined
        }
    }

    /**
     * 应用一次阶段跃迁。
     *
     * @param next 阶段
     * @param value 进度
     * @param reason 失败原因
     * @returns 无
     */
    function applyPhase(
        next: PixivImagePhase | 'idle' | 'done',
        value: number | null,
        reason?: string,
    ): void {
        phase.value = next
        if (next === 'done') {
            status.value = 'success'
            progress.value = 1
            clearFade()
            // 完成态保留环占位一小会儿再淡出，避免 100% 一闪而过。
            fadeTimer = globalThis.setTimeout(() => {
                fadeTimer = undefined
                ringVisible.value = false
            }, PIXIV_THUMB_FADE_MS)
            return
        }
        if (next === 'failed') {
            status.value = 'error'
            progress.value = null
            error.value = reason ?? null
            ringVisible.value = true
            return
        }
        status.value = 'loading'
        progress.value = value
        ringVisible.value = next !== 'idle'
    }

    /** 退回 idle：重新进入视口或切换地址时调用。 */
    function resetState(): void {
        clearFade()
        phase.value = 'idle'
        status.value = 'loading'
        progress.value = null
        speed.value = null
        ringVisible.value = false
        error.value = null
    }

    /**
     * 解析当前地址。
     *
     * @param refresh 是否跳过缓存强制重取
     * @returns 无
     */
    async function resolve(refresh = false): Promise<void> {
        const current = ++token
        unsubscribe?.()
        unsubscribe = null
        const local = localRejected ? null : (options.localUrl?.() ?? null)
        if (local) {
            // 本地图不联网也不画环：直接可用。
            src.value = local
            srcFromLocal = true
            loaded.value = false
            resetState()
            return
        }
        const remote = options.remoteUrl?.() ?? null
        src.value = null
        srcFromLocal = false
        loaded.value = false
        if (!remote) {
            resetState()
            phase.value = 'failed'
            status.value = 'error'
            return
        }
        const cached = cachedPixivImageUrl(remote)
        if (cached && !refresh) {
            src.value = cached
            resetState()
            return
        }
        if (isPixivImageFailed(remote) && !refresh) {
            applyPhase('failed', null)
            return
        }
        unsubscribe = subscribePixivImagePhase(remote, (event) => {
            if (current !== token) {
                return
            }
            speed.value = pixivImageSpeed(remote)
            applyPhase(event.phase, event.progress, event.error)
        })
        const known = pixivImagePhase(remote)
        applyPhase(known === 'done' ? 'resolving' : (known ?? 'resolving'), progress.value)
        const signed = await loadPixivImageUrl(remote, {
            usage: options.usage?.() ?? 'thumb',
            refresh,
        })
        if (current !== token) {
            return
        }
        if (signed) {
            src.value = signed
            return
        }
        // 引擎可能已经在别处分发过同一个地址的失败阶段，这里兜底一次。
        if (status.value !== 'error') {
            applyPhase('failed', null)
        }
    }

    /** 开始解析：eager 直接开始，否则等进入视口。 */
    function activate(retry = 0): void {
        cancelActivationFrame()
        stopObserve?.()
        stopObserve = null
        if (disposed) {
            return
        }
        const element = options.root?.() ?? null
        if (options.eager?.() === true || options.root === undefined) {
            applyPhase('queued', null)
            void resolve()
            return
        }
        // root 尚未渲染（长列表首帧）：等一帧再观察视口，不能空喊观察导致批量取图。
        if (!element) {
            applyPhase('queued', null)
            if (retry >= 2) {
                // 连续两帧仍无节点：确属没有可观察元素，退回直接解析避免永久挂起。
                void resolve()
                return
            }
            const waitFrame = (): void => {
                activationFrame = null
                if (!disposed) {
                    activate(retry + 1)
                }
            }
            activationFrame =
                typeof requestAnimationFrame === 'function'
                    ? requestAnimationFrame(waitFrame)
                    : setTimeout(waitFrame, 0)
            return
        }
        applyPhase('queued', null)
        stopObserve = observeOnce(element, () => {
            stopObserve = null
            void resolve()
        })
    }

    /** 图片解码完成：环立刻淡出。 */
    function onLoad(): void {
        loaded.value = true
        if (phase.value !== 'failed') {
            applyPhase('done', 1)
        }
    }

    /**
     * 图片解码失败：本地图先回落到上游代理，其余情况转失败态并保留重试入口。
     *
     * 本地缩略图 404（索引待重建、pack 缺失或签名过期）时整张卡会空着，
     * 上游方形缩略图总比空白可读，因此这里先换源，只有换源也不行才报失败。
     *
     * @returns 无
     */
    function onError(): void {
        loaded.value = false
        src.value = null
        if (srcFromLocal && options.remoteUrl?.()) {
            localRejected = true
            srcFromLocal = false
            void resolve()
            return
        }
        applyPhase('failed', null)
    }

    /** 失败后重试：清掉失败黑名单并强制重取。 */
    function retry(): void {
        const remote = options.remoteUrl?.() ?? null
        if (!remote) {
            return
        }
        forgetPixivImageFailure(remote)
        error.value = null
        void resolve(true)
    }

    watch(
        addressKey,
        () => {
            const key = addressKey()
            if (key === lastKey) {
                // 地址没变：保留当前已解码的图片，只等待下次真正换源。
                return
            }
            lastKey = key
            localRejected = false
            if (mounted) {
                activate()
            }
        },
        { flush: 'post' },
    )

    if (getCurrentInstance() !== null) {
        onMounted(() => {
            mounted = true
            lastKey = addressKey()
            // 挂载后 rootRef 才有值，此时再观察视口；root 尚未渲染时等一帧重试。
            if ((options.root?.() ?? null) === null && options.eager?.() !== true) {
                void nextTick(() => {
                    activate()
                })
                return
            }
            activate()
        })
    } else {
        // 不在组件里（单元测试或纯逻辑调用）：没有挂载时机可用，直接开始。
        lastKey = addressKey()
        activate()
    }

    onScopeDispose(() => {
        disposed = true
        cancelActivationFrame()
        clearFade()
        unsubscribe?.()
        stopObserve?.()
    })

    return {
        src,
        phase,
        status,
        progress,
        speed,
        ringVisible,
        error,
        loaded,
        activate,
        onLoad,
        onError,
        retry,
    }
}
