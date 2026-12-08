import { onBeforeUnmount, ref, type Ref } from 'vue'

/** 滚动容器的几何信息。 */
export interface ScrollMetrics {
    /** 已滚动距离（px） */
    scrollTop: number
    /** 内容总高度（px） */
    scrollHeight: number
    /** 可视区高度（px） */
    clientHeight: number
}

/** 滚动到底部自动加载的选项。 */
export interface UseInfiniteScrollOptions {
    /** 是否允许加载：无下一页、正在加载或已出错时应返回 false */
    canLoad: () => boolean
    /** 触底后执行的加载动作 */
    load: () => void | Promise<void>
    /** 距底部多少像素内触发，默认 300 */
    threshold?: number
    /** 滚动事件最小间隔（毫秒），默认 100 */
    throttleMs?: number
}

/** 滚动到底部自动加载的句柄。 */
export interface InfiniteScrollHandle {
    /** 滚动容器模板引用，绑到列表根节点的 ref */
    scrollElement: Ref<HTMLElement | null>
    /** 滚动回调，绑到容器的 scroll 事件 */
    onScroll: () => void
    /** 模板 ref 回调，绑到列表根节点的 :ref */
    setScrollElement: (element: unknown) => void
    /** 主动检查一次，列表内容变化后可调用 */
    check: () => void
}

/**
 * 判断滚动容器是否已经接近底部。
 *
 * 只比较视口底部与内容底部的剩余距离，不依赖具体列表结构，
 * 因此作者、标签以及后续普通长列表可以共用同一套触发判断。
 *
 * @param metrics 滚动容器几何信息
 * @param threshold 提前触发的剩余距离（px），默认 300
 * @returns 距底部小于等于阈值时为 true
 */
export function isNearScrollBottom(metrics: ScrollMetrics, threshold = 300): boolean {
    return metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight <= threshold
}

/**
 * 创建滚动到底部自动加载逻辑。
 *
 * 监听组件自己的滚动容器，在距底部阈值内调用加载动作；
 * 滚动事件按时间片节流，并在调度与执行时各检查一次 `canLoad`，
 * 因此加载在途、没有下一页或已出错时不会重复发起请求。
 * 手动「加载更多」按钮仍由页面保留，作为失败后的兜底与无障碍入口。
 *
 * @param options 可加载判断、加载动作、阈值与节流间隔
 * @returns 滚动容器引用、滚动回调与主动检查方法
 */
export function useInfiniteScroll(options: UseInfiniteScrollOptions): InfiniteScrollHandle {
    /** 滚动容器。 */
    const scrollElement = ref<HTMLElement | null>(null)
    /** 提前触发的剩余距离。 */
    const threshold = options.threshold ?? 300
    /** 滚动事件最小间隔。 */
    const throttleMs = options.throttleMs ?? 100
    /** 待执行的节流定时器。 */
    let timer: number | undefined

    /**
     * 接收模板 ref 回调。
     *
     * 用函数 ref 而不是字符串 ref：模板里对 ref 变量做字符串绑定会被当成
     * 普通表达式取值，类型检查与运行时都不可靠。
     *
     * @param element 模板元素或组件实例
     * @returns 无
     */
    function setScrollElement(element: unknown): void {
        scrollElement.value = element instanceof HTMLElement ? element : null
    }

    /**
     * 读取滚动容器的几何信息。
     *
     * @returns 几何信息；容器不存在时为 null
     */
    function readMetrics(): ScrollMetrics | null {
        const node = scrollElement.value
        if (node === null) {
            return null
        }
        return {
            scrollTop: node.scrollTop,
            scrollHeight: node.scrollHeight,
            clientHeight: node.clientHeight,
        }
    }

    /**
     * 检查一次是否需要加载。
     *
     * @returns 无
     */
    function check(): void {
        if (!options.canLoad()) {
            return
        }
        const metrics = readMetrics()
        if (metrics !== null && isNearScrollBottom(metrics, threshold)) {
            void options.load()
        }
    }

    /**
     * 滚动事件入口：合并同一时间片内的多次滚动。
     *
     * @returns 无
     */
    function onScroll(): void {
        if (timer !== undefined || !options.canLoad()) {
            return
        }
        timer = window.setTimeout(
            () => {
                timer = undefined
                check()
            },
            Math.max(0, throttleMs),
        )
    }

    onBeforeUnmount(() => {
        if (timer !== undefined) {
            window.clearTimeout(timer)
            timer = undefined
        }
    })

    return { scrollElement, onScroll, setScrollElement, check }
}
