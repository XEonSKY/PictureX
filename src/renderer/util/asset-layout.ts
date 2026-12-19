import { nextTick, onBeforeUnmount, ref, watch, type Ref } from 'vue'
import { defineStore } from './store'

/** 资产列表布局：矩阵、瀑布流、详情列表。 */
export type AssetLayout = 'grid' | 'masonry' | 'list'

/**
 * 布局偏好的本地存储键。
 *
 * 版本号随默认页调整升一档：旧的 `grid` 默认值会把升级后的首屏钉在矩阵上，
 * 换一个键让所有人先落到新默认页，之后再记住自己的选择。
 */
const storageKey = 'px.asset-layout.v2'

/** 布局切换选项，供页面切换器复用；顺序即切换按钮顺序。 */
export const assetLayouts: readonly AssetLayout[] = ['masonry', 'grid', 'list']

/**
 * 读取本地保存的布局偏好。
 *
 * @returns 合法布局；从未选择过时为 null
 */
function readStoredLayout(): AssetLayout | null {
    try {
        const stored = window.localStorage.getItem(storageKey)
        if (stored === 'grid' || stored === 'masonry' || stored === 'list') {
            return stored
        }
    } catch {
        // 隐私模式或禁用存储时忽略，使用默认布局
    }
    return null
}

/** 启动时读到的用户选择；为空表示还没选过，落到默认页。 */
const storedLayout = readStoredLayout()

/** 资产列表布局 store：跨页面共享并持久化到 localStorage。 */
const assetLayoutStore = defineStore(
    'asset.layout',
    () => ({
        /** 跨页面共享的当前页面。 */
        layout: ref<AssetLayout>(storedLayout ?? 'masonry') as Ref<AssetLayout>,
    }),
    {
        reset: (state) => {
            state.layout.value = 'masonry'
        },
    },
)
const assetLayout = assetLayoutStore.layout

watch(assetLayout, (value) => {
    try {
        window.localStorage.setItem(storageKey, value)
    } catch {
        // 写入失败不影响当前会话
    }
})

/**
 * 获取共享的当前页面引用。
 *
 * @returns 当前页面引用
 */
export function useAssetLayout(): Ref<AssetLayout> {
    return assetLayout
}

/** 页面切换器。 */
export interface AssetPageSwitch {
    /** 当前页面，跨页面共享并持久化。 */
    layout: Ref<AssetLayout>
    /** 内容区入场动画是否进行中，由容器 class 触发。 */
    entering: Ref<boolean>
    /** 切换到目标页面；切回时恢复到该页面记住的位置。 */
    switchPage: (next: AssetLayout) => Promise<void>
    /** 清空所有页面的浏览位置，换相册或回到列表时调用。 */
    reset: () => void
}

/** 内容区入场动画时长，与样式里的 160ms 保持一致。 */
const enterDurationMs = 160

/** 滚动位置被虚拟画布高度夹紧时的最大重试帧数，约 200ms。 */
const restoreFrameLimit = 12

/**
 * 等待下一动画帧。
 *
 * @returns 下一帧开始后完成的 Promise
 */
function nextFrame(): Promise<void> {
    return new Promise((resolve) => {
        requestAnimationFrame(() => {
            resolve()
        })
    })
}

/**
 * 在宿主容器里找到资产滚动容器。
 *
 * 三种页面各自暴露带 data-asset-scroller 的滚动节点，宿主不需要知道具体是哪一个。
 *
 * @param host 宿主容器
 * @returns 滚动容器；尚未挂载时为 null
 */
function resolveScroller(host: HTMLElement | null): HTMLElement | null {
    return host?.querySelector<HTMLElement>('[data-asset-scroller]') ?? null
}

/**
 * 找到承载入场动画的内容区元素。
 *
 * @param host 宿主容器
 * @returns 内容区元素；尚未挂载时为 null
 */
function resolvePageElement(host: HTMLElement | null): HTMLElement | null {
    if (!host) {
        return null
    }
    if (host.classList.contains('asset-page')) {
        return host
    }
    return host.querySelector<HTMLElement>('.asset-page')
}

/**
 * 创建当前页面切换器与三个页面各自的滚动记忆。
 *
 * 矩阵缩放由共享的缩放模块跨页面提供，这里只记滚动位置：三个页面是独立组件，
 * 切换即整块替换，因此位置只能在挂载后写回。
 *
 * @param host 返回承载滚动容器的宿主元素，通常是包住内容区的 div
 * @returns 页面切换器
 */
export function useAssetPages(host: () => HTMLElement | null): AssetPageSwitch {
    /** 各页面记住的滚动位置。 */
    const memory = new Map<AssetLayout, number>()
    const entering = ref(false)
    /** 恢复序号：连续切换时只有最后一次恢复有写回权限。 */
    let restoreToken = 0
    let enterTimer: number | undefined

    /**
     * 记录当前页面的滚动位置。
     *
     * @returns 无
     */
    function remember(): void {
        const element = resolveScroller(host())
        if (!element) {
            return
        }
        memory.set(assetLayout.value, element.scrollTop)
    }

    /**
     * 重新播放内容区入场动画。
     *
     * @returns 无
     */
    function replayEnter(): void {
        entering.value = false
        if (enterTimer !== undefined) {
            window.clearTimeout(enterTimer)
            enterTimer = undefined
        }
        void nextTick(() => {
            const element = resolvePageElement(host())
            // 移除与重新添加 class 之间必须强制一次回流，否则浏览器会合并两次样式，动画不会重启。
            if (element) {
                void element.offsetWidth
            }
            entering.value = true
            enterTimer = window.setTimeout(() => {
                enterTimer = undefined
                entering.value = false
            }, enterDurationMs)
        })
    }

    /**
     * 把滚动容器恢复到目标位置。
     *
     * 虚拟画布高度由新页面的布局换算得出，挂载首帧可能还没就位，
     * 写入会被浏览器夹紧到 0，因此连续几帧重写，直到位置落定。
     *
     * @param element 滚动容器
     * @param target 目标滚动距离
     * @param token 恢复序号
     * @returns 恢复完成或重试用尽后完成
     */
    async function settleScroll(
        element: HTMLElement,
        target: number,
        token: number,
    ): Promise<void> {
        for (let attempt = 0; attempt < restoreFrameLimit; attempt += 1) {
            if (token !== restoreToken || !element.isConnected) {
                return
            }
            element.scrollTop = target
            await nextFrame()
            if (Math.abs(element.scrollTop - target) <= 1) {
                return
            }
        }
    }

    /**
     * 切换到目标页面并恢复该页面的浏览位置。
     *
     * @param next 目标页面
     * @returns 恢复完成后完成
     */
    async function switchPage(next: AssetLayout): Promise<void> {
        if (next === assetLayout.value) {
            return
        }
        remember()
        const token = ++restoreToken
        assetLayout.value = next
        replayEnter()
        await nextTick()
        const element = resolveScroller(host())
        if (!element) {
            return
        }
        await settleScroll(element, memory.get(next) ?? 0, token)
    }

    /**
     * 清空所有页面的浏览位置。
     *
     * @returns 无
     */
    function reset(): void {
        memory.clear()
    }

    onBeforeUnmount(() => {
        remember()
        if (enterTimer !== undefined) {
            window.clearTimeout(enterTimer)
            enterTimer = undefined
        }
    })

    return { layout: assetLayout, entering, switchPage, reset }
}
