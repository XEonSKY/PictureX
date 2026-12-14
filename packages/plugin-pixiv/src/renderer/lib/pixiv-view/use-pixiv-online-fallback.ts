import { onBeforeUnmount, watch, type Ref } from 'vue'
import { t } from '@picturex/renderer/lib/i18n'
import {
    registerPixivFallbackHandler,
    reportPixivOnlineFailure,
    reportPixivOnlineSuccess,
    resetPixivOnlineHealth,
} from '../pixiv-online-health'

/** 在线失败回落组合式的参数。 */
export interface UsePixivOnlineFallbackOptions {
    /** 当前来源象限 */
    source: Ref<'local' | 'online'>
    /** 页面级一次性提示 */
    notice: Ref<string>
}

/** 在线失败回落句柄。 */
export interface PixivOnlineFallbackState {
    /** 在线面板加载失败：累计一次连续失败 */
    onPanelError: () => void
    /** 在线面板从失败中恢复：连续失败清零 */
    onPanelRecovered: () => void
}

/**
 * 在线连续失败达到阈值时把来源切回本地并提示一次。
 *
 * 阈值与一次性触发由 lib/pixiv-online-health 统一管理，这里只负责转发；
 * 手动切回本地等于承认在线不可用，顺手清空计数，下次进在线重新累计。
 *
 * @param options 来源象限与页面提示
 * @returns 面板错误 / 恢复事件的处理函数
 */
export function usePixivOnlineFallback(
    options: UsePixivOnlineFallbackOptions,
): PixivOnlineFallbackState {
    /**
     * 回落到本地象限并提示一次。
     *
     * @returns 无
     */
    function fallbackToLocal(): void {
        if (options.source.value !== 'online') {
            return
        }
        options.source.value = 'local'
        options.notice.value = t('pixiv.onlineFallback')
        resetPixivOnlineHealth()
    }

    const stopFallbackWatch = registerPixivFallbackHandler(fallbackToLocal)

    watch(options.source, (next) => {
        if (next === 'local') {
            resetPixivOnlineHealth()
        }
    })

    /**
     * 面板加载失败：在线来源下累计一次连续失败。
     *
     * @returns 无
     */
    function onPanelError(): void {
        if (options.source.value !== 'online') {
            return
        }
        reportPixivOnlineFailure()
    }

    /**
     * 面板从失败中恢复：连续失败清零。
     *
     * @returns 无
     */
    function onPanelRecovered(): void {
        reportPixivOnlineSuccess()
    }

    onBeforeUnmount(stopFallbackWatch)

    return { onPanelError, onPanelRecovered }
}
