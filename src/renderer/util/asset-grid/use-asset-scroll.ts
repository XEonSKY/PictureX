import { nextTick, onBeforeUnmount, onMounted, ref, watch, type Ref } from 'vue'
import type { AssetSummary } from '../../contracts'
import type { AssetLayout } from '../asset-layout'

/** 视口尺寸变化时的滚动锚点：视口顶部对应的资产与像素偏移。 */
export interface AssetResizeAnchor {
    /** 锚点资产在完整列表中的下标 */
    readonly index: number
    /** 视口顶部相对锚点资产顶部的偏移（像素，可为负） */
    readonly offset: number
    /** 捕获时的布局 */
    readonly layout: AssetLayout
    /** 捕获时的窗口起始下标；窗口被替换后锚点不再有效 */
    readonly startIndex: number
}

/** 无限滚动与视口观测的输入。 */
export interface AssetScrollOptions {
    /** 滚动容器 */
    scroller: Ref<HTMLElement | null>
    /** 视口宽度，由本模块写入 */
    viewportWidth: Ref<number>
    /** 视口高度，由本模块写入 */
    viewportHeight: Ref<number>
    /** 滚动偏移，由本模块写入 */
    scrollTop: Ref<number>
    /** 页面边距，由本模块从 Token 同步 */
    gutter: Ref<number>
    /** 当前已加载的资产列表 */
    items: () => AssetSummary[]
    /** 当前布局 */
    layout: () => AssetLayout
    /** 是否还有更多分页 */
    hasMore: () => boolean
    /** 是否正在加载下一页 */
    loadingMore: () => boolean
    /** 已加载部分的实际高度 */
    loadedHeight: () => number
    /** 请求下一页 */
    onLoadMore: () => void
    /** 当前窗口在完整列表中的起始下标；省略表示窗口从 0 开始 */
    startIndex?: () => number
    /** 窗口在虚拟画布上的顶部像素位置 */
    windowTop?: () => number
    /** 窗口在虚拟画布上的底部像素位置 */
    windowBottom?: () => number
    /**
     * 把滚动位置换算成完整列表下标。
     *
     * 拖动滚动条跳到远离已加载窗口的位置时，用它把滚动位置换成目标下标，
     * 一次取到对应区域，而不是逐页补过去。
     */
    seekTarget?: (scrollTop: number) => number | null
    /** 请求直接跳到某个下标 */
    onSeek?: (index: number) => void
    /** 视口尺寸变化前捕获滚动锚点；返回 null 表示当前布局无需锚定 */
    captureResizeAnchor?: () => AssetResizeAnchor | null
    /** 视口尺寸与几何更新后恢复锚点，避免同一次滚动位置被新列数换算成另一批资产 */
    restoreResizeAnchor?: (anchor: AssetResizeAnchor) => void
}

/** 无限滚动状态。 */
export interface AssetScrollState {
    /** 滚动事件处理函数 */
    onScroll: () => void
    /** 是否处于滚动中（滚动静止后自动复位），用于精简瓦片渲染 */
    scrolling: Ref<boolean>
    /** 视口是否已越过已加载内容的末端，此时需要连续补页 */
    beyondLoaded: Ref<boolean>
    /** 是否正在连续调整窗口尺寸；期间渲染层应收窄 overscan 降低重排量 */
    resizing: Ref<boolean>
    /** 最近一次真实滚动事件的毫秒时间戳，用于区分用户滚动与程序化定位 */
    lastScrollEventAt: () => number
}

/** 视口宽度量化步长，拖动窗口时避免每 1px 重排一次。 */
const viewportQuantum = 8

/** 视口高度量化步长；高度只影响可见范围，粗一档可再省一半重排。 */
const viewportHeightQuantum = 16

/** 连续 resize 的判定窗口：最后一次尺寸变化后多久算「已停手」。 */
const resizeSettleMs = 140

/** 滚动结束判定延迟。 */
const scrollIdleMs = 160

/** 常规预取节流间隔；越界补页不受此限制。 */
const prefetchThrottleMs = 300

/** 跨区跳转的最小间隔：连续拖动滚动条时只处理最新一次。 */
const seekThrottleMs = 240

/**
 * 观测滚动容器并驱动无限滚动分页。
 *
 * 视口尺寸经 ResizeObserver 合并到动画帧再写回，并量化到 8px 网格，
 * 拖动窗口时重排次数减少一个数量级；滚动帧内只用缓存的已加载高度判断，
 * 不读取 scrollHeight，避免强制同步布局。
 *
 * 视口越过已加载内容末端时进入「越界补页」：不节流地连续取页直到覆盖视口。
 *
 * @param options 滚动与分页输入
 * @returns 滚动状态
 */
export function useAssetScroll(options: AssetScrollOptions): AssetScrollState {
    let observer: ResizeObserver | null = null
    let resizeFrame: number | null = null
    let scrollFrame: number | null = null
    let retryTimer: number | null = null
    let seekRetryTimer: number | null = null
    let idleTimer: number | null = null
    let pendingWidth = 0
    let pendingHeight = 0
    let lastLoadRequest = 0
    /** 上次跨区跳转的时间戳。 */
    let lastSeekAt = 0
    let lastScrollEventAt = 0
    /** 上次同步页边距时的宽度分档，避免每帧读取计算样式。 */
    let gutterBucket = -1

    const scrolling = ref(false)
    const beyondLoaded = ref(false)
    const resizing = ref(false)
    let resizeSettleTimer: number | null = null

    /**
     * 视口接近末尾时请求下一页。
     *
     * @param immediate 是否忽略节流（越界补页时使用）
     * @returns 无
     */
    function requestMore(immediate = false): void {
        if (!options.hasMore() || options.loadingMore()) {
            return
        }
        const now = Date.now()
        if (!immediate && now - lastLoadRequest < prefetchThrottleMs) {
            // 视口尚未填满时需要继续链式加载；否则被节流丢弃的请求会让列表停止增长。
            if (retryTimer === null) {
                retryTimer = window.setTimeout(
                    () => {
                        retryTimer = null
                        requestMore()
                    },
                    prefetchThrottleMs - (now - lastLoadRequest),
                )
            }
            return
        }
        lastLoadRequest = now
        options.onLoadMore()
    }

    /**
     * 按滚动位置检查是否需要继续加载。
     *
     * @param element 滚动容器
     * @returns 无
     */
    function checkLoad(element: HTMLElement): void {
        // 滚动条拖动期间暂停 seek/补页：内容高度反复变化会让滑块与指针脱节。
        // 拖动结束后滚动条会补发一次 scroll 事件，届时再按最终位置取数。
        if (element.classList.contains('px-scrollbar-dragging')) {
            return
        }
        const bottom = element.scrollTop + options.viewportHeight.value
        const loaded = options.loadedHeight()
        const viewport = options.viewportHeight.value
        const windowTop = options.windowTop?.() ?? 0
        const windowBottom = options.windowBottom?.() ?? loaded
        const target = options.seekTarget?.(element.scrollTop) ?? null
        const farFromWindow =
            element.scrollTop + viewport < windowTop - viewport ||
            element.scrollTop > windowBottom + viewport
        /*
         * 滚动条被拖到远离已加载窗口的位置时，直接按目标下标取一页：
         * 逐页补过去要等几十次往返，大相册上完全不可用。
         */
        if (target !== null && options.onSeek && farFromWindow) {
            // 跨区跳转优先于串行补页：不能因为滚动期间已经起了一次追加请求就退化成逐页加载。
            beyondLoaded.value = false
            if (!options.loadingMore()) {
                const now = Date.now()
                const wait = seekThrottleMs - (now - lastSeekAt)
                if (wait <= 0) {
                    lastSeekAt = now
                    options.onSeek(target)
                } else if (seekRetryTimer === null) {
                    // 拖动期间可能连续触发跨区跳转：节流后必须补一次最终位置，否则会停在空白区。
                    seekRetryTimer = window.setTimeout(() => {
                        seekRetryTimer = null
                        const current = options.scroller.value
                        if (current) {
                            checkLoad(current)
                        }
                    }, wait)
                }
            }
            return
        }
        beyondLoaded.value = options.hasMore() && bottom > loaded + 1
        if (options.hasMore() && loaded - bottom < 600) {
            requestMore(beyondLoaded.value)
        }
    }

    /**
     * 标记滚动开始，静止一段时间后复位。
     *
     * @returns 无
     */
    function markScrolling(): void {
        if (!scrolling.value) {
            scrolling.value = true
        }
        if (idleTimer !== null) {
            window.clearTimeout(idleTimer)
        }
        idleTimer = window.setTimeout(() => {
            idleTimer = null
            scrolling.value = false
        }, scrollIdleMs)
    }

    /**
     * 在动画帧内更新滚动偏移并检查是否需要继续加载。
     *
     * @returns 无
     */
    function onScroll(): void {
        lastScrollEventAt = Date.now()
        markScrolling()
        if (scrollFrame !== null) {
            return
        }
        scrollFrame = requestAnimationFrame(() => {
            scrollFrame = null
            const element = options.scroller.value
            if (!element) {
                return
            }
            options.scrollTop.value = element.scrollTop
            checkLoad(element)
        })
    }

    /**
     * 从 CSS Token 读取响应式页边距；宽度分档未变时跳过。
     *
     * @param element 滚动容器
     * @param width 当前视口宽度
     * @returns 无
     */
    function syncGutter(element: HTMLElement, width: number): void {
        const bucket = Math.floor(width / 120)
        if (bucket === gutterBucket) {
            return
        }
        gutterBucket = bucket
        const raw = getComputedStyle(element).getPropertyValue('--px-page-gutter')
        const value = Number.parseFloat(raw)
        if (Number.isFinite(value) && value > 0) {
            options.gutter.value = value
        }
    }

    /**
     * 应用视口尺寸；量化后未变时跳过，避免窗口拖拽期间反复重排。
     *
     * @param width 视口宽度
     * @param height 视口高度
     * @returns 无
     */
    function applyViewport(width: number, height: number): void {
        const element = options.scroller.value
        // 宽度向下取整：量化值绝不超过真实宽度，否则按它算出的行/瓦片会横向溢出，
        // 溢出就算被 overflow-x 裁掉，右侧一列也会被切边。
        const nextWidth = Math.floor(width / viewportQuantum) * viewportQuantum
        const nextHeight = Math.round(height / viewportHeightQuantum) * viewportHeightQuantum
        if (element) {
            syncGutter(element, width)
        }
        if (
            nextWidth === options.viewportWidth.value &&
            nextHeight === options.viewportHeight.value
        ) {
            return
        }
        // 先按旧几何捕获视口顶部的锚点，等新几何与 DOM 都更新后再把同一资产放回视口顶部。
        const anchor = options.captureResizeAnchor?.() ?? null
        options.viewportWidth.value = nextWidth
        options.viewportHeight.value = nextHeight
        if (anchor !== null) {
            void nextTick(() => {
                options.restoreResizeAnchor?.(anchor)
            })
        }
        if (element) {
            requestAnimationFrame(() => checkLoad(element))
        }
    }

    watch(
        () => [options.items().length, options.hasMore(), options.loadingMore(), options.layout()],
        () => {
            requestAnimationFrame(() => {
                const element = options.scroller.value
                if (!element) {
                    return
                }
                checkLoad(element)
                if (element.scrollHeight <= element.clientHeight + 600) {
                    requestMore()
                }
            })
        },
    )

    onMounted(() => {
        const element = options.scroller.value
        if (!element) {
            return
        }
        options.viewportWidth.value =
            Math.floor(element.clientWidth / viewportQuantum) * viewportQuantum
        options.viewportHeight.value =
            Math.round(element.clientHeight / viewportHeightQuantum) * viewportHeightQuantum
        syncGutter(element, element.clientWidth)
        observer = new ResizeObserver((entries) => {
            const entry = entries[0]
            if (!entry) {
                return
            }
            pendingWidth = entry.contentRect.width
            pendingHeight = entry.contentRect.height
            resizing.value = true
            if (resizeSettleTimer !== null) {
                window.clearTimeout(resizeSettleTimer)
            }
            resizeSettleTimer = window.setTimeout(() => {
                resizeSettleTimer = null
                resizing.value = false
            }, resizeSettleMs)
            if (resizeFrame !== null) {
                return
            }
            resizeFrame = requestAnimationFrame(() => {
                resizeFrame = null
                applyViewport(pendingWidth, pendingHeight)
            })
        })
        observer.observe(element)
        requestAnimationFrame(() => requestMore())
    })

    onBeforeUnmount(() => {
        observer?.disconnect()
        if (resizeSettleTimer !== null) {
            window.clearTimeout(resizeSettleTimer)
            resizeSettleTimer = null
        }
        if (resizeFrame !== null) {
            cancelAnimationFrame(resizeFrame)
            resizeFrame = null
        }
        if (scrollFrame !== null) {
            cancelAnimationFrame(scrollFrame)
            scrollFrame = null
        }
        if (retryTimer !== null) {
            window.clearTimeout(retryTimer)
            retryTimer = null
        }
        if (seekRetryTimer !== null) {
            window.clearTimeout(seekRetryTimer)
            seekRetryTimer = null
        }
        if (idleTimer !== null) {
            window.clearTimeout(idleTimer)
            idleTimer = null
        }
    })

    return {
        onScroll,
        scrolling,
        beyondLoaded,
        resizing,
        lastScrollEventAt: () => lastScrollEventAt,
    }
}
