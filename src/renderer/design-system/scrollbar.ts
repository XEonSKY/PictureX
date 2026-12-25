/**
 * 自定义滚动条核心逻辑。
 *
 * 参考 Element Plus 的 `el-scrollbar`：保留原生滚动行为，隐藏原生滚动条，
 * 在元素上叠加可拖拽的细滚动条。尺寸与显隐遵循 HarmonyOS 规范：
 * 宽 4px、距边 4px、最小长度 48px、无操作 2s 后淡出。
 */

import type { ObjectDirective } from 'vue'

/** 滚动条粗细。 */
const barSize = 4

/** 滚动条距容器边缘的距离。 */
const edgeInset = 4

/** 竖向滚动条的最小长度，仅保证仍可抓取。 */
const minThumbLength = 20

/** 停止操作后隐藏的延时。 */
const hideDelay = 2000

/** 点击轨道时滚动一屏的比例。 */
const pageRatio = 0.9

/** 拖动状态。 */
interface DragState {
    /** 拖动方向 */
    readonly axis: 'x' | 'y'
    /** 按下时的鼠标坐标 */
    readonly start: number
    /** 按下时滑块相对轨道的偏移 */
    readonly startOffset: number
    /** 按下时轨道长度 */
    readonly track: number
    /** 按下时滑块长度 */
    readonly thumbLength: number
}

/** 已挂载的滚动条实例。 */
export interface OverlayScrollbar {
    /** 重新计算滚动条尺寸与位置。 */
    update(): void
    /** 滚动到指定位置。 */
    scrollTo(options: ScrollToOptions): void
    /** 销毁滚动条并清理监听。 */
    dispose(): void
}

/** 元素到滚动条实例的映射，便于重复挂载时复用。 */
const registry = new WeakMap<HTMLElement, OverlayScrollbar>()

/** 窗口级事件的订阅者回调签名。 */
type WindowListener = (event: Event) => void

/** resize 订阅者。 */
const resizeSubscribers = new Set<WindowListener>()

/** 祖先滚动（capture 阶段）订阅者及其宿主元素。 */
const ancestorScrollSubscribers = new Map<WindowListener, Node>()

/** 滚动目标 → 命中订阅者的缓存；订阅变化时重置。 */
let ancestorScrollMatchCache = new WeakMap<Node, WindowListener[]>()

/** 窗口级监听是否已安装。 */
let globalListenersInstalled = false

/** 派发 resize 事件到全部订阅者。 */
function dispatchResize(event: Event): void {
    for (const listener of resizeSubscribers) {
        listener(event)
    }
}

/** 派发祖先滚动事件到全部订阅者。 */
function dispatchAncestorScroll(event: Event): void {
    const target = event.target
    if (!(target instanceof Node)) {
        return
    }
    let matched = ancestorScrollMatchCache.get(target)
    if (!matched) {
        matched = []
        for (const [listener, host] of ancestorScrollSubscribers) {
            if (target === host || target.contains(host)) {
                matched.push(listener)
            }
        }
        ancestorScrollMatchCache.set(target, matched)
    }
    for (const listener of matched) {
        listener(event)
    }
}

/**
 * 安装全局单例窗口监听；所有滚动条实例共享一份 resize 与 capture scroll 监听。
 */
function ensureGlobalListeners(): void {
    if (globalListenersInstalled) {
        return
    }
    window.addEventListener('resize', dispatchResize)
    // capture 阶段能收到祖先滚动容器的事件；scroll 本身不冒泡。
    window.addEventListener('scroll', dispatchAncestorScroll, { capture: true, passive: true })
    globalListenersInstalled = true
}

/**
 * 订阅窗口 resize 事件。
 *
 * @param listener 订阅回调
 * @returns 无
 */
function subscribeResize(listener: WindowListener): void {
    ensureGlobalListeners()
    resizeSubscribers.add(listener)
}

/**
 * 订阅祖先滚动事件。
 *
 * @param listener 订阅回调
 * @returns 无
 */
function subscribeAncestorScroll(listener: WindowListener, host: Node): void {
    ensureGlobalListeners()
    ancestorScrollSubscribers.set(listener, host)
    ancestorScrollMatchCache = new WeakMap<Node, WindowListener[]>()
}

/**
 * 退订窗口 resize 事件。
 *
 * @param listener 订阅回调
 * @returns 无
 */
function unsubscribeResize(listener: WindowListener): void {
    resizeSubscribers.delete(listener)
}

/**
 * 退订祖先滚动事件。
 *
 * @param listener 订阅回调
 * @returns 无
 */
function unsubscribeAncestorScroll(listener: WindowListener): void {
    ancestorScrollSubscribers.delete(listener)
    ancestorScrollMatchCache = new WeakMap<Node, WindowListener[]>()
}

/**
 * 创建覆盖式自定义滚动条。
 *
 * @param host 承载滚动内容的元素
 * @returns 滚动条实例；已有实例时返回 null
 */
export function attachOverlayScrollbar(host: HTMLElement): OverlayScrollbar | null {
    if (typeof window === 'undefined' || typeof document === 'undefined') {
        return null
    }
    if (registry.has(host)) {
        return null
    }

    host.classList.add('px-scrollbar-host')

    const verticalBar = document.createElement('div')
    verticalBar.className = 'px-scrollbar-bar px-scrollbar-bar--vertical'
    const verticalThumb = document.createElement('div')
    verticalThumb.className = 'px-scrollbar-thumb'
    verticalBar.appendChild(verticalThumb)

    const horizontalBar = document.createElement('div')
    horizontalBar.className = 'px-scrollbar-bar px-scrollbar-bar--horizontal'
    const horizontalThumb = document.createElement('div')
    horizontalThumb.className = 'px-scrollbar-thumb'
    horizontalBar.appendChild(horizontalThumb)

    document.body.append(verticalBar, horizontalBar)

    let hovering = false
    let dragging: DragState | null = null
    let hideTimer: ReturnType<typeof setTimeout> | undefined
    let frame: number | null = null
    let visible = false
    let intersecting = true
    let verticalLength = 0
    let verticalOffset = 0
    let horizontalLength = 0
    let horizontalOffset = 0

    /** 缓存的几何量；只有尺寸或内容变化时才重新测量。 */
    interface Metrics {
        /** 竖向可滚动距离 */
        readonly verticalMax: number
        /** 竖向滑块可移动距离 */
        readonly verticalTravel: number
        /** 横向可滚动距离 */
        readonly horizontalMax: number
        /** 横向滑块可移动距离 */
        readonly horizontalTravel: number
    }

    let metrics: Metrics | null = null

    /**
     * 测量宿主尺寸与内容长度，写入滚动条轨道几何与滑块长度。
     *
     * 会读取布局，因此只在 ResizeObserver、窗口 resize 与内容变化时调用；
     * 滚动帧内只调用 {@link syncThumb}，避免每帧强制同步布局。
     *
     * @returns 无
     */
    function measure(): void {
        // 拖动期间冻结几何：内容高度随补页变化时，重算滑块长度会让滑块在指针下跳动。
        // 拖动结束后 stopDrag 会补一次 measure。
        if (dragging) {
            return
        }
        const rect = host.getBoundingClientRect()
        const { clientWidth, clientHeight, scrollWidth, scrollHeight } = host
        const hasVertical = scrollHeight > clientHeight + 1
        const hasHorizontal = scrollWidth > clientWidth + 1
        const trackHeight = Math.max(1, clientHeight - edgeInset * 2)
        const trackWidth = Math.max(1, clientWidth - edgeInset * 2)

        verticalBar.style.left = `${String(Math.round(rect.right - edgeInset - barSize))}px`
        verticalBar.style.top = `${String(Math.round(rect.top + edgeInset))}px`
        verticalBar.style.height = `${String(Math.round(trackHeight))}px`
        horizontalBar.style.left = `${String(Math.round(rect.left + edgeInset))}px`
        horizontalBar.style.top = `${String(Math.round(rect.bottom - edgeInset - barSize))}px`
        horizontalBar.style.width = `${String(Math.round(trackWidth))}px`

        const verticalMax = Math.max(0, scrollHeight - clientHeight)
        const horizontalMax = Math.max(0, scrollWidth - clientWidth)

        if (hasVertical && rect.height > 0 && scrollHeight > 0) {
            verticalLength = Math.max(
                minThumbLength,
                Math.round((clientHeight / scrollHeight) * trackHeight),
            )
            verticalThumb.style.height = `${String(verticalLength)}px`
        }
        verticalBar.classList.toggle('is-visible-track', hasVertical)

        if (hasHorizontal && rect.width > 0 && scrollWidth > 0) {
            horizontalLength = Math.max(
                minThumbLength,
                Math.round((clientWidth / scrollWidth) * trackWidth),
            )
            horizontalThumb.style.width = `${String(horizontalLength)}px`
        }
        horizontalBar.classList.toggle('is-visible-track', hasHorizontal)

        metrics = {
            verticalMax,
            verticalTravel: Math.max(0, trackHeight - verticalLength),
            horizontalMax,
            horizontalTravel: Math.max(0, trackWidth - horizontalLength),
        }
        syncThumb()
    }

    /**
     * 按缓存的几何量与当前滚动位置移动滑块。
     *
     * 只读 `scrollTop` / `scrollLeft`（不会触发布局），因此可以每帧调用。
     *
     * @returns 无
     */
    function syncThumb(): void {
        if (!metrics) {
            return
        }
        // 拖动期间滑块位置由指针位移直接写入，避免按（可能已变化的）内容高度重算而抖动。
        if (dragging) {
            return
        }
        verticalOffset =
            metrics.verticalMax > 0
                ? Math.round((host.scrollTop / metrics.verticalMax) * metrics.verticalTravel)
                : 0
        verticalThumb.style.transform = `translateY(${String(verticalOffset)}px)`
        horizontalOffset =
            metrics.horizontalMax > 0
                ? Math.round((host.scrollLeft / metrics.horizontalMax) * metrics.horizontalTravel)
                : 0
        horizontalThumb.style.transform = `translateX(${String(horizontalOffset)}px)`
    }

    /**
     * 重新测量并同步滑块；供外部在尺寸变化后调用。
     *
     * @returns 无
     */
    function update(): void {
        measure()
    }

    /** 显示滚动条并重置隐藏计时。 */
    function show(): void {
        if (!intersecting) {
            return
        }
        if (!visible) {
            visible = true
            verticalBar.classList.add('is-visible')
            horizontalBar.classList.add('is-visible')
        }
        if (hideTimer !== undefined) {
            clearTimeout(hideTimer)
        }
        hideTimer = setTimeout(() => {
            hideTimer = undefined
            if (hovering || dragging) {
                return
            }
            visible = false
            verticalBar.classList.remove('is-visible')
            horizontalBar.classList.remove('is-visible')
        }, hideDelay)
    }

    /** 隐藏滚动条。 */
    function hide(): void {
        if (hovering || dragging) {
            return
        }
        visible = false
        verticalBar.classList.remove('is-visible')
        horizontalBar.classList.remove('is-visible')
    }

    /** 按帧合并滚动事件的刷新；滚动帧只移动滑块，不重新测量。 */
    function scheduleUpdate(): void {
        if (frame !== null) {
            return
        }
        frame = requestAnimationFrame(() => {
            frame = null
            syncThumb()
        })
    }

    /** 处理滚动。 */
    function onScroll(): void {
        scheduleUpdate()
        show()
    }

    /**
     * 祖先容器滚动后重新测量位置。
     *
     * 轨道固定在 `document.body` 上，祖先滚动（设置页分类栏、抽屉、弹窗内列表）
     * 不会触发宿主自身的尺寸变化；这里监听捕获阶段的滚动事件，按帧重算矩形。
     * 宿主自己的滚动由 `onScroll` 处理，避免每帧强制布局。
     *
     * @param event 滚动事件
     * @returns 无
     */
    function onAncestorScroll(event: Event): void {
        if (event.target === host || dragging) {
            return
        }
        // 只有宿主的祖先容器滚动才会影响 body 轨道位置；无关滚动已在派发层过滤。
        if (frame !== null) {
            return
        }
        frame = requestAnimationFrame(() => {
            frame = null
            measure()
        })
    }

    /** 处理鼠标进入。 */
    function onEnter(): void {
        hovering = true
        show()
    }

    /** 处理鼠标离开。 */
    function onLeave(): void {
        hovering = false
        if (frame === null) {
            update()
        }
        if (hideTimer !== undefined) {
            clearTimeout(hideTimer)
        }
        hideTimer = setTimeout(() => {
            hideTimer = undefined
            hide()
        }, 400)
    }

    /**
     * 开始拖动。
     *
     * @param event 鼠标事件
     * @param axis 拖动方向
     * @param travel 可移动距离
     * @param thumbLength 滑块长度
     * @returns 无
     */
    function startDrag(
        event: MouseEvent,
        axis: 'x' | 'y',
        travel: number,
        thumbLength: number,
    ): void {
        const maxScroll =
            axis === 'y'
                ? host.scrollHeight - host.clientHeight
                : host.scrollWidth - host.clientWidth
        const movable = travel - thumbLength
        if (maxScroll <= 0 || movable <= 0) {
            return
        }
        event.preventDefault()
        event.stopPropagation()
        dragging = {
            axis,
            start: axis === 'y' ? event.clientY : event.clientX,
            startOffset: axis === 'y' ? verticalOffset : horizontalOffset,
            track: travel,
            thumbLength,
        }
        host.classList.add('px-scrollbar-dragging')
        show()
        window.addEventListener('mousemove', onDragMove)
        window.addEventListener('mouseup', stopDrag)
    }

    /** 处理拖动移动。 */
    function onDragMove(event: MouseEvent): void {
        if (!dragging) {
            return
        }
        const axis = dragging.axis
        // 每次移动都按当前内容高度重算映射：补页或跨区 seek 改变 scrollHeight 后仍然跟手。
        const maxScroll =
            axis === 'y'
                ? host.scrollHeight - host.clientHeight
                : host.scrollWidth - host.clientWidth
        const movable = Math.max(0, dragging.track - dragging.thumbLength)
        if (movable <= 0 || maxScroll <= 0) {
            return
        }
        const current = axis === 'y' ? event.clientY : event.clientX
        const offset = Math.min(
            movable,
            Math.max(0, dragging.startOffset + current - dragging.start),
        )
        const next = (offset / movable) * maxScroll
        if (axis === 'y') {
            host.scrollTop = next
            verticalOffset = offset
            verticalThumb.style.transform = `translateY(${String(offset)}px)`
        } else {
            host.scrollLeft = next
            horizontalOffset = offset
            horizontalThumb.style.transform = `translateX(${String(offset)}px)`
        }
    }

    /** 结束拖动。 */
    function stopDrag(): void {
        if (!dragging) {
            return
        }
        dragging = null
        host.classList.remove('px-scrollbar-dragging')
        window.removeEventListener('mousemove', onDragMove)
        window.removeEventListener('mouseup', stopDrag)
        // 拖动期间暂停了测量；松手后按最新内容高度校准滑块并补一次滚动检查，
        // 否则「拖到底部」松开后不会触发补页。
        measure()
        host.dispatchEvent(new Event('scroll'))
        if (!hovering) {
            show()
        }
    }

    /**
     * 点击轨道时翻页。
     *
     * @param event 鼠标事件
     * @param axis 方向
     * @returns 无
     */
    function onTrackClick(event: MouseEvent, axis: 'x' | 'y'): void {
        if (dragging) {
            return
        }
        const bar = axis === 'y' ? verticalBar : horizontalBar
        const rect = bar.getBoundingClientRect()
        if (axis === 'y') {
            const position = event.clientY - rect.top
            const thumbCenter = verticalOffset + verticalLength / 2
            host.scrollBy({
                top:
                    position < thumbCenter
                        ? -host.clientHeight * pageRatio
                        : host.clientHeight * pageRatio,
                behavior: 'smooth',
            })
        } else {
            const position = event.clientX - rect.left
            const thumbCenter = horizontalOffset + horizontalLength / 2
            host.scrollBy({
                left:
                    position < thumbCenter
                        ? -host.clientWidth * pageRatio
                        : host.clientWidth * pageRatio,
                behavior: 'smooth',
            })
        }
    }

    verticalThumb.addEventListener('mousedown', (event) => {
        startDrag(event, 'y', Math.max(1, host.clientHeight - edgeInset * 2), verticalLength)
    })
    horizontalThumb.addEventListener('mousedown', (event) => {
        startDrag(event, 'x', Math.max(1, host.clientWidth - edgeInset * 2), horizontalLength)
    })
    verticalBar.addEventListener('mousedown', (event) => {
        onTrackClick(event, 'y')
    })
    horizontalBar.addEventListener('mousedown', (event) => {
        onTrackClick(event, 'x')
    })
    for (const bar of [verticalBar, horizontalBar]) {
        bar.addEventListener('mouseenter', onEnter)
        bar.addEventListener('mouseleave', onLeave)
    }

    host.addEventListener('scroll', onScroll, { passive: true })
    host.addEventListener('mouseenter', onEnter)
    host.addEventListener('mouseleave', onLeave)

    const observer = new ResizeObserver(() => {
        update()
    })
    observer.observe(host)
    const observeChildren = (): void => {
        for (const child of Array.from(host.children)) {
            observer.observe(child)
        }
    }
    observeChildren()
    const childObserver = new MutationObserver(() => {
        observeChildren()
        update()
    })
    childObserver.observe(host, { childList: true })

    const intersection = new IntersectionObserver((entries) => {
        const entry = entries[0]
        intersecting = entry?.isIntersecting ?? true
        if (!intersecting) {
            verticalBar.classList.remove('is-visible')
            horizontalBar.classList.remove('is-visible')
        }
    })
    intersection.observe(host)

    subscribeResize(scheduleUpdate)
    subscribeAncestorScroll(onAncestorScroll, host)

    update()
    if (host.scrollHeight > host.clientHeight + 1 || host.scrollWidth > host.clientWidth + 1) {
        show()
    }

    const instance: OverlayScrollbar = {
        update,
        scrollTo(options: ScrollToOptions): void {
            host.scrollTo(options)
        },
        dispose(): void {
            if (frame !== null) {
                cancelAnimationFrame(frame)
                frame = null
            }
            if (hideTimer !== undefined) {
                clearTimeout(hideTimer)
                hideTimer = undefined
            }
            window.removeEventListener('mousemove', onDragMove)
            window.removeEventListener('mouseup', stopDrag)
            unsubscribeResize(scheduleUpdate)
            unsubscribeAncestorScroll(onAncestorScroll)
            host.removeEventListener('scroll', onScroll)
            host.removeEventListener('mouseenter', onEnter)
            host.removeEventListener('mouseleave', onLeave)
            observer.disconnect()
            childObserver.disconnect()
            intersection.disconnect()
            verticalBar.remove()
            horizontalBar.remove()
            host.classList.remove('px-scrollbar-host')
            registry.delete(host)
        },
    }

    registry.set(host, instance)
    return instance
}

/**
 * 自定义滚动条指令，在现有滚动容器上加 `v-px-scrollbar` 即可。
 *
 * 传 `false` 表示当前形态不需要滚动条（例如移动端悬浮底栏）：
 * 不挂载、也不保留 overlay 细条，避免内容轻微溢出时冒出一条竖线。
 */
export const vPxScrollbar: ObjectDirective<HTMLElement, boolean | undefined> = {
    mounted(element, binding) {
        if (binding.value !== false) {
            attachOverlayScrollbar(element)
        }
    },
    updated(element, binding) {
        const instance = registry.get(element)
        if (binding.value === false) {
            instance?.dispose()
            return
        }
        if (instance === undefined) {
            attachOverlayScrollbar(element)
        }
    },
    unmounted(element) {
        registry.get(element)?.dispose()
    },
}
