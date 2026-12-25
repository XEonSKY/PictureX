/**
 * 独立文件查看器的窗口外观状态：系统全屏与顶部栏自动隐藏、详情抽屉空闲自动收起。
 */
import { ref, watch, type Ref } from 'vue'
import { useWindowFullscreen } from '../util/viewer/fullscreen'

/** 外观状态依赖。 */
export interface LocalViewerChromeOptions {
    /** 当前抽屉面板。 */
    readonly drawer: Ref<string | null>
    /** 编辑器是否打开。 */
    readonly editorOpen: Ref<boolean>
}

/** 创建独立文件查看器外观状态组合式。 */
export function useLocalViewerChrome(options: LocalViewerChromeOptions) {
    /** 全屏时顶部栏是否可见：指针静止后自动隐藏，只留画面与窗口三键。 */
    const chromeVisible = ref(true)
    /** 顶部栏自动隐藏计时器。 */
    let chromeTimer: ReturnType<typeof setTimeout> | null = null
    /** 全屏下顶部栏的空闲隐藏时长。 */
    const chromeIdleMs = 2500
    /** 详情面板是否被指针悬停：悬停期间不自动收起。 */
    const drawerHovered = ref(false)
    /** 详情面板长时间无操作后自动收起的计时器。 */
    let drawerTimer: ReturnType<typeof setTimeout> | null = null
    /** 详情面板自动收起前的空闲时长。 */
    const drawerIdleMs = 10_000

    /** 全屏下显示顶部栏并重置隐藏计时。 */
    function showChrome(): void {
        if (!isFullscreen.value) {
            return
        }
        chromeVisible.value = true
        if (chromeTimer !== null) {
            clearTimeout(chromeTimer)
        }
        chromeTimer = setTimeout(() => {
            chromeVisible.value = false
            chromeTimer = null
        }, chromeIdleMs)
    }

    /** 清掉顶部栏的隐藏计时器。 */
    function clearChromeTimer(): void {
        if (chromeTimer !== null) {
            clearTimeout(chromeTimer)
            chromeTimer = null
        }
    }

    /** 清掉详情面板的自动收起计时器。 */
    function clearDrawerTimer(): void {
        if (drawerTimer !== null) {
            clearTimeout(drawerTimer)
            drawerTimer = null
        }
    }

    /** 重新计时：详情面板打开期间，长时间没有操作就自动收起。 */
    function scheduleDrawerHide(): void {
        clearDrawerTimer()
        if (options.drawer.value === null || drawerHovered.value || options.editorOpen.value) {
            return
        }
        drawerTimer = setTimeout(() => {
            drawerTimer = null
            if (!drawerHovered.value) {
                options.drawer.value = null
            }
        }, drawerIdleMs)
    }

    /** 指针活动统一重置详情面板的空闲计时。 */
    function onPointerActivity(): void {
        scheduleDrawerHide()
        showChrome()
    }

    /** 指针进入详情面板：暂停自动收起。 */
    function onDrawerEnter(): void {
        drawerHovered.value = true
        clearDrawerTimer()
    }

    /** 指针离开详情面板：重新开始空闲计时。 */
    function onDrawerLeave(): void {
        drawerHovered.value = false
        scheduleDrawerHide()
    }

    /** 是否处于系统全屏：全屏时收掉舞台留白。 */
    const {
        isFullscreen,
        sync: syncFullscreen,
        toggle: toggleWindowFullscreen,
    } = useWindowFullscreen({
        onChange: (fullscreen) => {
            chromeVisible.value = true
            if (fullscreen) {
                showChrome()
            } else {
                clearChromeTimer()
            }
        },
    })

    /** 切换查看器全屏（图片与视频共用同一条路径）。 */
    async function toggleViewerFullscreen(): Promise<void> {
        await toggleWindowFullscreen()
    }

    watch(options.drawer, (value) => {
        if (value === null) {
            clearDrawerTimer()
            return
        }
        scheduleDrawerHide()
    })

    /** 组件卸载时清理全部计时器。 */
    function disposeChrome(): void {
        clearDrawerTimer()
        clearChromeTimer()
    }

    return {
        isFullscreen,
        syncFullscreen,
        toggleViewerFullscreen,
        chromeVisible,
        showChrome,
        clearChromeTimer,
        drawerHovered,
        scheduleDrawerHide,
        onPointerActivity,
        onDrawerEnter,
        onDrawerLeave,
        clearDrawerTimer,
        disposeChrome,
    }
}
