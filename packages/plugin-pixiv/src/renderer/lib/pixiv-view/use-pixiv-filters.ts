import {
    computed,
    onActivated,
    onBeforeUnmount,
    onDeactivated,
    onMounted,
    ref,
    type ComputedRef,
    type Ref,
} from 'vue'
import { t } from '@picturex/renderer/lib/i18n'

/** 侧栏并排的最小窗口宽度；与样式里的断点保持同一个值。 */
const asideBreakpoint = '(min-width: 840px)'

/** 筛选侧栏状态。 */
export interface PixivFiltersState {
    /** 当前窗口是否够宽能并排显示侧栏 */
    wide: Ref<boolean>
    /** 侧栏是否展开 */
    asideOpen: Ref<boolean>
    /** 侧栏聚合是否已挂载 */
    filtersMounted: Ref<boolean>
    /** 侧栏开关的图标按钮文案 */
    asideLabel: ComputedRef<string>
    /** 切换侧栏：用户主动打开时立即挂载聚合 */
    toggleAside: () => void
    /** 关闭侧栏（窄屏浮层的遮罩与关闭按钮） */
    closeAside: () => void
    /** 首屏作品出结果后延后挂载侧栏聚合 */
    scheduleFilters: () => void
}

/**
 * 管理作者/标签筛选侧栏的宽度断点、开合与延迟挂载。
 *
 * 宽屏并排展开，窄屏收起改走浮层；用户手动切换后不再随窗口宽度自动改动。
 * 首屏先出作品，作者/标签两个重聚合延后到空闲或侧栏交互时再拉。
 *
 * @returns 侧栏状态与交互方法
 */
export function usePixivFilters(): PixivFiltersState {
    /** 窗口宽度查询；在 setup 阶段就建好，首帧即可按宽度决定侧栏形态。 */
    const wideQuery = window.matchMedia(asideBreakpoint)
    /** 当前窗口是否够宽能并排显示侧栏。 */
    const wide = ref(wideQuery.matches)
    /** 侧栏是否展开：宽屏默认并排展开，窄屏默认收起并改走浮层。 */
    const asideOpen = ref(wide.value)
    /** 用户是否手动切换过侧栏：手动切换后不再随窗口宽度自动改动。 */
    const asideTouched = ref(false)
    /** 侧栏聚合是否已挂载。 */
    const filtersMounted = ref(false)
    /** 侧栏聚合的延迟挂载定时器。 */
    let filtersTimer: number | undefined

    /** 侧栏开关的图标按钮文案。 */
    const asideLabel = computed<string>(() =>
        asideOpen.value ? t('pixiv.filter.hide') : t('pixiv.filter.show'),
    )

    /**
     * 挂载侧栏聚合，并清掉延迟定时器。
     *
     * @returns 无
     */
    function mountFilters(): void {
        if (filtersTimer !== undefined) {
            window.clearTimeout(filtersTimer)
            filtersTimer = undefined
        }
        filtersMounted.value = true
    }

    /**
     * 首屏作品出结果后，延后一拍再挂载侧栏聚合。
     *
     * 定时器在下一个任务里执行，保证作品卡片先完成渲染，作者/标签的两个聚合查询
     * 不会和作品查询挤在同一帧里。
     *
     * @returns 无
     */
    function scheduleFilters(): void {
        if (filtersMounted.value || filtersTimer !== undefined) {
            return
        }
        filtersTimer = window.setTimeout(mountFilters, 120)
    }

    /**
     * 切换侧栏：用户主动打开时立即挂载聚合。
     *
     * @returns 无
     */
    function toggleAside(): void {
        asideTouched.value = true
        asideOpen.value = !asideOpen.value
        if (asideOpen.value) {
            mountFilters()
        }
    }

    /**
     * 关闭侧栏（窄屏浮层的遮罩与关闭按钮）。
     *
     * 与顶部按钮一样记为「用户手动切换过」，之后不再随窗口宽度自动改回。
     *
     * @returns 无
     */
    function closeAside(): void {
        asideTouched.value = true
        asideOpen.value = false
    }

    /**
     * 同步侧栏与窗口宽度的对应关系。
     *
     * @returns 无
     */
    function onWideChange(): void {
        const next = wideQuery.matches
        if (next === wide.value) {
            return
        }
        wide.value = next
        // 用户手动切换过就尊重其选择；没动过则跟随断点：宽屏并排展开、窄屏收起走浮层。
        if (!asideTouched.value) {
            asideOpen.value = next
        }
    }

    /**
     * 绑定宽度断点监听。
     *
     * @returns 无
     */
    function bindWideQuery(): void {
        wideQuery.addEventListener('change', onWideChange)
    }

    /**
     * 解绑宽度断点监听。
     *
     * @returns 无
     */
    function unbindWideQuery(): void {
        wideQuery.removeEventListener('change', onWideChange)
    }

    onMounted(() => {
        bindWideQuery()
        // 宽屏侧栏默认就展开，聚合直接挂上，不必等作品首屏出结果。
        if (asideOpen.value) {
            scheduleFilters()
        }
    })

    onActivated(bindWideQuery)

    onDeactivated(unbindWideQuery)

    onBeforeUnmount(() => {
        unbindWideQuery()
        if (filtersTimer !== undefined) {
            window.clearTimeout(filtersTimer)
            filtersTimer = undefined
        }
    })

    return { wide, asideOpen, filtersMounted, asideLabel, toggleAside, closeAside, scheduleFilters }
}
