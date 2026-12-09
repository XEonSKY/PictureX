import { onBeforeUnmount, onMounted, ref, type Ref } from 'vue'
import type { EngineEvent } from '@picturex/contracts'
import { createPixivRevisionSignal } from './use-pixiv-revision'

/** Pixiv 页面共享的数据代次。 */
export interface PixivDataState {
    /** 作品库完整总数 */
    worksTotal: Ref<number>
    /** 作品库刷新信号，同步或手动刷新后递增 */
    worksRevision: Ref<number>
    /** 在线推荐流刷新信号：只给在线面板用，切回本地再回来不必重拉上游 */
    onlineRevision: Ref<number>
    /** 侧栏刷新信号 */
    filtersRevision: Ref<number>
    /** 资料补全信号，递增即让作者/标签页强制重抓资料 */
    profileRevision: Ref<number>
    /** 让作品库与侧栏在下一次渲染后各自重载一次 */
    bumpData: () => void
    /** 只刷新作品库：同步过程中使用，避免侧栏作者/标签跟着每条进度重排 */
    bumpWorks: () => void
}

/**
 * 管理 Pixiv 页面的列表刷新信号与作品总数。
 *
 * 刷新信号统一由资源缓存承载，视图与各面板只消费代次数字。
 *
 * @returns 总数、五个代次与统一的刷新方法
 */
export function usePixivData(): PixivDataState {
    const worksTotal = ref(0)
    const works = createPixivRevisionSignal('pixiv.works.revision')
    const online = createPixivRevisionSignal('pixiv.online.revision')
    const filters = createPixivRevisionSignal('pixiv.filters.revision')
    const profile = createPixivRevisionSignal('pixiv.profile.revision')
    /** pixiv.refresh 事件订阅句柄，卸载时释放。 */
    let unsubscribe: (() => void) | undefined

    /**
     * 标记数据已变化：作品库与侧栏在下一次渲染后各自重载一次。
     *
     * 同步进行中不调用它，避免每件作品回来都让作者/标签聚合重排。
     *
     * @returns 无
     */
    function bumpData(): void {
        works.bump()
        filters.bump()
    }

    /**
     * 只刷新作品库。
     *
     * 同步过程中按节流频率调用，让列表持续出现新作品，又不触发侧栏聚合重排。
     *
     * @returns 无
     */
    function bumpWorks(): void {
        works.bump()
    }

    /**
     * 后台数据变化事件：只推进作品库代次，让列表面板走增量刷新。
     *
     * 作者与标签聚合不跟着每条事件重排，避免同步过程中侧栏闪烁。
     *
     * @param event 引擎事件
     * @returns 无
     */
    function onEngineEvent(event: EngineEvent): void {
        if (event.type !== 'pixiv.refresh') {
            return
        }
        if (event.scope === 'works' || event.scope === 'all') {
            bumpWorks()
        }
    }

    onMounted(() => {
        unsubscribe = window.picturex.engine.onEvent(onEngineEvent)
    })

    onBeforeUnmount(() => {
        unsubscribe?.()
        unsubscribe = undefined
    })

    return {
        worksTotal,
        worksRevision: works.revision,
        onlineRevision: online.revision,
        filtersRevision: filters.revision,
        profileRevision: profile.revision,
        bumpData,
        bumpWorks,
    }
}
