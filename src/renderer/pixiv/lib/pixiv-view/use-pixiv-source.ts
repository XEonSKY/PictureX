import { computed, onActivated, ref, watch, type ComputedRef, type Ref } from 'vue'
import type { PixivStatus } from '../../../contracts'
import { getPixivStatus } from '../../api/pixiv'
import { t } from '../../../util/i18n'
import { describeIpcError } from '../../../util/ipc-error'
import { createPixivRevisionSignal } from './use-pixiv-revision'

/** 来源与离线状态组合式的参数。 */
export interface UsePixivSourceOptions {
    /** 引擎是否就绪：就绪后读一次登录状态 */
    ready: () => boolean
}

/** 来源与离线状态。 */
export interface PixivSourceState {
    /** Pixiv 登录状态 */
    status: Ref<PixivStatus | null>
    /** 状态加载中 */
    loading: Ref<boolean>
    /** 状态加载失败文案 */
    error: Ref<string | null>
    /** 是否已经加载过一次状态 */
    loaded: Ref<boolean>
    /** 是否已登录 Pixiv */
    configured: ComputedRef<boolean>
    /** 登录态版本号：每次重读状态递增，账号信息卡据此重取一次资料 */
    accountRevision: Ref<number>
    /** 内部视图域：本地作品库或在线推荐流；由首页入口决定，不再暴露顶栏开关 */
    source: Ref<'local' | 'online'>
    /** 读取 Pixiv 登录状态 */
    loadStatus: () => Promise<void>
}

/**
 * 管理 Pixiv 的内部视图域与登录状态。
 *
 * 不再提供顶栏「本地 / 在线」开关：首页同时聚合本地与在线内容，
 * 各列表视图由首页入口决定内部视图域；在线能力只看登录态。
 *
 * @param options 引擎就绪状态
 * @returns 登录状态、来源与离线判定
 */
export function usePixivSource(options: UsePixivSourceOptions): PixivSourceState {
    /** Pixiv 登录状态。 */
    const status = ref<PixivStatus | null>(null)
    /** 状态加载中。 */
    const loading = ref(true)
    /** 状态加载失败文案。 */
    const error = ref<string | null>(null)
    /** 是否已经加载过一次状态。 */
    const loaded = ref(false)
    const { revision: accountRevision, bump: bumpAccountRevision } =
        createPixivRevisionSignal('pixiv.account.revision')
    /** 是否已登录 Pixiv。 */
    const configured = computed<boolean>(() => status.value?.configured === true)
    /** 内部视图域：本地作品库或在线推荐流。 */
    const source = ref<'local' | 'online'>('local')

    /**
     * 读取 Pixiv 登录状态。
     *
     * @returns 无
     */
    async function loadStatus(): Promise<void> {
        loading.value = true
        error.value = null
        try {
            const next = await getPixivStatus()
            const changed = next.configured !== status.value?.configured
            status.value = next
            loaded.value = true
            // 只有登录态真正变化才让账号卡重取资料：getPixivMe 会请求上游，
            // 每次切回页面都刷新会白白消耗 1 req/s 的限流额度。
            if (changed) {
                bumpAccountRevision()
            }
        } catch (caught) {
            error.value = describeIpcError(caught, t('common.error'))
        } finally {
            loading.value = false
        }
    }

    watch(
        options.ready,
        (ready) => {
            if (ready && !loaded.value) {
                void loadStatus()
            }
        },
        { immediate: true },
    )

    // 页面被 KeepAlive 缓存：在设置页完成登录后切回来要重读一次，
    // 否则页头仍显示未登录，登录条也不会消失。
    onActivated(() => {
        if (options.ready() && loaded.value) {
            void loadStatus()
        }
    })

    return {
        status,
        loading,
        error,
        loaded,
        configured,
        accountRevision,
        source,
        loadStatus,
    }
}
