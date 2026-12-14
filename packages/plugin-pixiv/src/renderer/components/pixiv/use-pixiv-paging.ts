import { nextTick, type Ref } from 'vue'

/**
 * 触底加载。
 *
 * 只按「距底部剩余距离」判断，不做虚拟化：Pixiv 列表是普通长列表，
 * 一屏之外的卡片不需要提前渲染。加载完成后调用 `check` 再判一次，
 * 内容不足一屏时自动补到撑满视口，不会出现「只显示 60 个」。
 */
export interface PixivBottomTrigger {
    /** 滚动回调，直接绑到容器的 scroll 事件 */
    onScroll: () => void
    /** 主动检查一次，数据变化后调用 */
    check: () => void
}

/**
 * 创建触底触发器。
 *
 * @param element 滚动容器
 * @param canLoad 是否允许继续加载（还有下一页且不在加载中）
 * @param load 触底时执行
 * @param distance 提前触发的剩余距离（px）
 * @returns 触发器
 */
export function usePixivBottomTrigger(
    element: Ref<HTMLElement | null>,
    canLoad: () => boolean,
    load: () => void,
    distance = 420,
): PixivBottomTrigger {
    /**
     * 判断是否已经接近底部。
     *
     * @returns 无
     */
    function check(): void {
        const node = element.value
        if (!node || !canLoad()) {
            return
        }
        const remaining = node.scrollHeight - node.scrollTop - node.clientHeight
        if (remaining <= distance) {
            load()
        }
    }

    return {
        onScroll: check,
        check: () => {
            void nextTick(check)
        },
    }
}
