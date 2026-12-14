import { nextTick, onActivated, onMounted, ref, watch } from 'vue'
import { useScrollMemory } from '@picturex/renderer/lib/scroll-memory'

/** 滚动记忆组合式的参数。 */
export interface UsePixivScrollOptions {
    /** 滚动记忆键：子视图 + 对象键 + 来源 */
    key: () => string
}

/** 滚动记忆句柄。 */
export interface PixivScrollState {
    /** 模板 ref 写入函数：主区节点从这里找当前可见子视图的滚动容器 */
    setMainRef: (value: unknown) => void
    /** 记录当前滚动位置（绑定滚动事件时使用） */
    save: () => void
}

/**
 * Pixiv 页面的滚动记忆。
 *
 * 子视图切换后解析一次滚动容器，滚动帧里不重复查 DOM；
 * KeepAlive 把 DOM 移出文档后 scrollTop 会归零，返回时按帧写回。
 *
 * @param options 业务键
 * @returns 主区引用与保存方法
 */
export function usePixivScroll(options: UsePixivScrollOptions): PixivScrollState {
    /** 主区节点。 */
    const mainRef = ref<HTMLElement | null>(null)
    /** 当前子视图的滚动容器。 */
    const scrollTarget = ref<HTMLElement | null>(null)

    /**
     * 解析当前可见的滚动容器。
     *
     * 作品库隐藏时仍保留在文档里（不再 display:none），因此要跳过隐藏层里的滚动节点；
     * KeepAlive 缓存中的子视图已经脱离文档，不会出现在查询结果里。
     *
     * @returns 滚动容器；没有时返回 null
     */
    function resolveScroller(): HTMLElement | null {
        const nodes = mainRef.value?.querySelectorAll<HTMLElement>(
            [
                '.pixiv-grid-view__scroll',
                '.collection__works',
                '.pixiv-authors',
                '.pixiv-tags',
                '.pixiv-home',
                '.me__scroll',
            ].join(', '),
        )
        if (!nodes) {
            return null
        }
        for (const node of nodes) {
            if (node.closest('.pixiv__view--hidden') === null) {
                return node
            }
        }
        return null
    }

    /** 子视图滚动记忆：KeepAlive 把 DOM 移出文档后 scrollTop 会归零，返回时按帧写回。 */
    const memory = useScrollMemory({
        key: options.key,
        scroller: () => scrollTarget.value,
    })

    /**
     * 重新解析滚动容器并恢复位置。
     *
     * @returns 无
     */
    function refresh(): void {
        void nextTick(() => {
            scrollTarget.value = resolveScroller()
            memory.restore()
        })
    }

    watch(options.key, refresh)

    onMounted(refresh)

    onActivated(refresh)

    /**
     * 写入主区节点：模板用函数 ref 绑定，避免字符串 ref 在静态检查里被当成未使用。
     *
     * @param value 模板 ref 传入的节点
     * @returns 无
     */
    function setMainRef(value: unknown): void {
        mainRef.value = (value as HTMLElement | null) ?? null
    }

    return { setMainRef, save: memory.save }
}
