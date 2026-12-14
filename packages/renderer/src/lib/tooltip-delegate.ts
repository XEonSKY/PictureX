/**
 * 全局提示层：事件委托 + 单一浮层。
 *
 * 界面上有上百处原生 `title`，逐个换成组件会为每张瓦片挂一层实例；
 * 这里用一次监听复用同一个浮层：鼠标移入或键盘聚焦时读取 `data-tip` 或 `title`，
 * 把 `title` 暂存为 `data-tip` 并移除，避免系统提示与自定义提示同时出现。
 */

/** 浮层出现前的悬停延迟，与 PxTooltip 保持同一节奏。 */
const SHOW_DELAY_MS = 350

/** 距视口边缘的最小间距。 */
const VIEWPORT_MARGIN = 8

/** 当前浮层元素；只创建一次。 */
let tipElement: HTMLDivElement | null = null

/** 当前已挂提示的目标。 */
let currentTarget: HTMLElement | null = null

/** 延迟显示计时器。 */
let showTimer: number | undefined

/** 是否已经安装。 */
let installed = false

/**
 * 确保浮层元素存在。
 *
 * @returns 浮层元素
 */
function ensureElement(): HTMLDivElement {
    if (tipElement) {
        return tipElement
    }
    const element = document.createElement('div')
    element.className = 'px-global-tip'
    element.setAttribute('role', 'tooltip')
    element.hidden = true
    document.body.appendChild(element)
    tipElement = element
    return element
}

/**
 * 读取元素上要展示的提示文本。
 *
 * @param element 目标元素
 * @returns 提示文本；没有时为空串
 */
function readTip(element: HTMLElement): string {
    const data = element.dataset['tip']
    if (typeof data === 'string' && data.trim() !== '') {
        return data.trim()
    }
    const title = element.getAttribute('title')
    if (title !== null && title.trim() !== '') {
        return title.trim()
    }
    return ''
}

/**
 * 把原生 title 收进口径：转存到 data-tip，并在没有可访问名称时补 aria-label。
 *
 * @param element 目标元素
 * @returns 无
 */
function absorbTitle(element: HTMLElement): void {
    const title = element.getAttribute('title')
    if (title === null) {
        return
    }
    if (!element.dataset['tip']) {
        element.dataset['tip'] = title
    }
    if (!element.hasAttribute('aria-label') && !element.hasAttribute('aria-labelledby')) {
        element.setAttribute('aria-label', title)
    }
    // 移除原生 title 后浏览器不再弹系统提示，只保留自定义浮层。
    element.removeAttribute('title')
}

/**
 * 隐藏浮层并清空状态。
 *
 * @returns 无
 */
function hide(): void {
    if (showTimer !== undefined) {
        window.clearTimeout(showTimer)
        showTimer = undefined
    }
    currentTarget = null
    if (tipElement) {
        tipElement.hidden = true
        tipElement.textContent = ''
    }
}

/**
 * 把浮层定位到目标元素下方，超出视口时翻到上方。
 *
 * @param target 目标元素
 * @returns 无
 */
function position(target: HTMLElement): void {
    const element = ensureElement()
    const rect = target.getBoundingClientRect()
    const tipRect = element.getBoundingClientRect()
    const center = rect.left + rect.width / 2
    const half = tipRect.width / 2
    const left = Math.min(
        Math.max(center - half, VIEWPORT_MARGIN),
        window.innerWidth - tipRect.width - VIEWPORT_MARGIN,
    )
    const below = rect.bottom + 8
    const top =
        below + tipRect.height > window.innerHeight - VIEWPORT_MARGIN
            ? Math.max(VIEWPORT_MARGIN, rect.top - tipRect.height - 8)
            : below
    element.style.left = `${String(Math.round(left))}px`
    element.style.top = `${String(Math.round(top))}px`
}

/**
 * 在目标上展示提示。
 *
 * @param target 目标元素
 * @returns 无
 */
function show(target: HTMLElement): void {
    const text = readTip(target)
    if (text === '') {
        return
    }
    absorbTitle(target)
    currentTarget = target
    const element = ensureElement()
    element.textContent = text
    element.hidden = false
    position(target)
}

/**
 * 鼠标进入：延迟显示，避免划过整片网格时到处弹提示。
 *
 * @param event 鼠标事件
 * @returns 无
 */
function onPointerOver(event: Event): void {
    const target = (event.target as Element | null)?.closest<HTMLElement>('[data-tip], [title]')
    if (!target || target === currentTarget || target.closest('.px-global-tip') !== null) {
        return
    }
    // 移动端底栏已有文字标签，再弹提示会挡住选中块，且拖拽时跟着乱跳。
    if (target.closest('.nav--compact') !== null) {
        return
    }
    hide()
    currentTarget = target
    showTimer = window.setTimeout(() => {
        showTimer = undefined
        if (currentTarget === target && target.isConnected) {
            show(target)
        }
    }, SHOW_DELAY_MS)
}

/**
 * 鼠标离开：立即收起。
 *
 * @param event 鼠标事件
 * @returns 无
 */
function onPointerOut(event: Event): void {
    const target = (event.target as Element | null)?.closest<HTMLElement>('[data-tip], [title]')
    if (!target || target !== currentTarget) {
        return
    }
    const next = (event as MouseEvent).relatedTarget
    if (next instanceof Node && target.contains(next)) {
        return
    }
    hide()
}

/**
 * 键盘聚焦：立即显示，鼠标离开后由 blur 收起。
 *
 * @param event 焦点事件
 * @returns 无
 */
function onFocusIn(event: Event): void {
    const target = (event.target as Element | null)?.closest<HTMLElement>('[data-tip], [title]')
    if (!target) {
        return
    }
    hide()
    currentTarget = target
    show(target)
}

/**
 * 失焦：收起。
 *
 * @param event 焦点事件
 * @returns 无
 */
function onFocusOut(event: Event): void {
    const target = (event.target as Element | null)?.closest<HTMLElement>('[data-tip], [title]')
    if (target && target === currentTarget) {
        hide()
    }
}

/**
 * 安装全局提示层；重复调用是幂等的。
 *
 * @returns 卸载函数
 */
export function installTooltipDelegate(): () => void {
    if (installed) {
        return uninstallTooltipDelegate
    }
    installed = true
    document.addEventListener('mouseover', onPointerOver, true)
    document.addEventListener('mouseout', onPointerOut, true)
    document.addEventListener('focusin', onFocusIn, true)
    document.addEventListener('focusout', onFocusOut, true)
    window.addEventListener('scroll', hide, true)
    window.addEventListener('blur', hide)
    return uninstallTooltipDelegate
}

/**
 * 卸载全局提示层。
 *
 * @returns 无
 */
function uninstallTooltipDelegate(): void {
    if (!installed) {
        return
    }
    installed = false
    document.removeEventListener('mouseover', onPointerOver, true)
    document.removeEventListener('mouseout', onPointerOut, true)
    document.removeEventListener('focusin', onFocusIn, true)
    document.removeEventListener('focusout', onFocusOut, true)
    window.removeEventListener('scroll', hide, true)
    window.removeEventListener('blur', hide)
    hide()
    tipElement?.remove()
    tipElement = null
}
