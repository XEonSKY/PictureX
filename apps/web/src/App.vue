<script setup lang="ts">
import { APP_EVENTS, dispatchAppEvent } from '@picturex/renderer/lib/app-events'
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import type { Component } from 'vue'
import type { EngineConnectionState, OpenFileRequest, Settings } from '@picturex/contracts'
import { defaultSettings } from '@picturex/contracts'
import { PxAppProvider, PxButton, PxIcon, PxIconButton } from '@picturex/ui'
import DebugLockOverlay from '@picturex/renderer/components/DebugLockOverlay.vue'
import PxNav from '@picturex/renderer/components/PxNav.vue'
import PxTitleBar from '@picturex/renderer/components/PxTitleBar.vue'
import DashboardView from './views/DashboardView.vue'
import HomeView from './views/HomeView.vue'
import LicenseView from './views/LicenseView.vue'
import MessagesView from './views/MessagesView.vue'
import SettingsView from './views/SettingsView.vue'
import TasksView from './views/TasksView.vue'
import { getSettings } from '@picturex/renderer/lib/engine'
import { ensureGlobalTags } from '@picturex/renderer/lib/global-tags'
import {
    describeRuntimeError,
    RUNTIME_ERROR_EVENT,
    type RuntimeErrorRecord,
} from '@picturex/renderer/lib/errors'
import {
    dismissNotify,
    notifications,
    notifyError,
    notifyInfo,
    notifySuccess,
    type NotifyEntry,
} from '@picturex/renderer/lib/notify'
import { seedAssetSort } from '@picturex/renderer/lib/asset-sort'
import { setLocale, t } from '@picturex/renderer/lib/i18n'
import { refreshMessagesUnread } from '@picturex/renderer/lib/messages-store'
import { applyPreferences } from '@picturex/renderer/lib/preferences'
import {
    isShellView,
    NAVIGATE_EVENT,
    navItems,
    requestOpenAlbumById,
    type ShellView,
} from '@picturex/renderer/lib/navigation'
import { pluginNavItems, pluginViews } from '@picturex/renderer/lib/plugin-registry'
import { syncRendererPlugins } from './lib/plugin-loader'
import { refreshTaskIndicator, useTaskIndicator } from '@picturex/renderer/lib/task-indicator'
import {
    configureHistory,
    initHistory,
    installHistoryNavigation,
    pushHistory,
} from '@picturex/renderer/lib/history'
import { taskTypeLabel } from '@picturex/renderer/components/tasks/task-format'
import { installTooltipDelegate } from '@picturex/renderer/lib/tooltip-delegate'
import { invalidateResource } from '@picturex/renderer/lib/resource'

/** 全局提示层的卸载函数。 */
let teardownTooltip: (() => void) | null = null

const connection = ref<EngineConnectionState>('connecting')
const view = ref<ShellView>('dashboard')

/**
 * 视图键到页面组件的映射。
 *
 * 用动态组件而不是 v-if 链，才能把页面放进 KeepAlive：
 * 切走再切回时保留筛选、滚动位置与已加载列表，不必重新请求。
 * 页面根节点直接承担 `.shell__page` 的 flex 布局；外层不能再包一层随 key 重建的 wrapper，
 * 否则 KeepAlive 实例会跟着销毁，缓存等于没有。各页面在 onDeactivated 里收起自己的浮层。
 */
const viewComponents: Record<ShellView, Component> = {
    dashboard: DashboardView,
    albums: HomeView,
    tasks: TasksView,
    settings: SettingsView,
    messages: MessagesView,
    license: LicenseView,
}

/** 内置视图与插件视图合并后的组件表。 */
const allViewComponents = computed<Record<ShellView, Component>>(() => {
    const map: Record<ShellView, Component> = { ...viewComponents }
    for (const view of pluginViews.value) {
        map[view.key] = view.component
    }
    return map
})

/** 当前挂载的页面组件；视图被卸载时回退到相册页。 */
const activeView = computed<Component>(() => allViewComponents.value[view.value] ?? HomeView)

/** 只有需要引擎就绪的页面接收 ready 属性；插件视图一律接收。 */
const readyViewKeys = computed(
    () =>
        new Set<string>([
            'dashboard',
            'albums',
            'settings',
            ...pluginViews.value.map((item) => item.key),
        ]),
)

/** 只有需要引擎就绪的页面接收 ready 属性。 */
const activeViewProps = computed<Record<string, unknown>>(() =>
    readyViewKeys.value.has(view.value) ? { ready: ready.value } : {},
)

/** 页面事件处理器表。 */
type PageListeners = Record<string, (...args: unknown[]) => void>

/**
 * 页面事件白名单。
 *
 * 只把页面真正声明过的事件绑上去：未声明的页面不会把它们当原生 DOM
 * 监听器挂到根元素，避免外部 dispatchEvent 串台。
 */
const viewListeners: Partial<Record<ShellView, PageListeners>> = {
    dashboard: { navigate: (next) => switchView(next as ShellView) },
    albums: {
        'import-started': () => {
            // 导入在后台跑：用户留在相册页，完成后再用提示把人叫回来。
            notifyInfo(t('import.background'), { key: 'import-started' })
        },
    },
    messages: { navigate: (next) => switchView(next as ShellView) },
    settings: { updated: (next) => applySettings(next as never) },
    license: {
        back: () => {
            switchView('settings')
        },
    },
}

/** 当前页面的事件监听器；没有声明事件的页面为空对象。 */
const activeViewListeners = computed(() => viewListeners[view.value] ?? {})
// 默认值由契约生成，渲染层不再维护第二份字段表。
const settings = ref<Settings>(structuredClone(defaultSettings))
const openedFile = ref<OpenFileRequest | null>(null)
/** 调试锁定覆盖层是否显示。 */
const debugLocked = ref(false)
/** Direction of the pending view transition; nav order defines forward. */
const slideDirection = ref<'forward' | 'back'>('forward')

/** Standalone viewer window opened through a file association. */
const viewerParams = new URLSearchParams(window.location.search)
const standaloneFile: OpenFileRequest | null =
    viewerParams.get('viewer') === '1'
        ? {
              path: viewerParams.get('path') ?? '',
              url: viewerParams.get('url') ?? '',
              name: viewerParams.get('name') ?? '',
          }
        : null

/** 独立查看器组件；启用插件后按需加载。 */
const LocalFileViewer = shallowRef<Component | null>(null)
/** 窗口级拖拽投放提示层；与独立查看器同包按需加载。 */
const ViewerDropLayer = shallowRef<Component | null>(null)
/** 是否已发起插件加载，避免重复 import。 */
let viewerRendererLoaded = false

/**
 * 按需加载独立查看器插件渲染层。
 *
 * 独立窗口必须立即加载，否则会先渲染主界面；主窗口只在开关启用时加载。
 *
 * @returns 无
 */
function ensureViewerRenderer(): void {
    if (viewerRendererLoaded) {
        return
    }
    viewerRendererLoaded = true
    void import('@picturex/plugin-viewer/renderer')
        .then((module) => {
            LocalFileViewer.value = module.LocalFileViewer
            ViewerDropLayer.value = module.ViewerDropLayer
        })
        .catch((error: unknown) => {
            console.error('[plugin] viewer renderer failed to load', error)
        })
}

// 独立查看器窗口由主进程按 viewer=1 创建，直接加载组件，避免闪出主界面。
if (standaloneFile) {
    ensureViewerRenderer()
}

let unsubscribeState: (() => void) | undefined
let unsubscribeOpenFile: (() => void) | undefined
let unsubscribeNavigate: (() => void) | undefined
let unsubscribeResume: (() => void) | undefined
let unsubscribeEngineEvents: (() => void) | undefined
let settingsLoaded = false

/** 任务悬浮入口与消息角标共用的数据。 */
const { activeTasks } = useTaskIndicator()

/** 指示器轮询定时器：事件驱动之外再兜一层，防止漏事件导致角标失真。 */
let indicatorTimer: number | undefined
/** 任务事件触发的刷新防抖。 */
let indicatorDebounce: number | undefined

/**
 * 刷新任务入口与消息角标。
 *
 * @returns 无
 */
function refreshIndicators(): void {
    void refreshTaskIndicator()
    void refreshMessagesUnread()
}

/**
 * 任务事件触发的防抖刷新：一次批量任务会连发很多状态事件。
 *
 * @returns 无
 */
function scheduleIndicatorRefresh(): void {
    if (indicatorDebounce !== undefined) {
        window.clearTimeout(indicatorDebounce)
    }
    indicatorDebounce = window.setTimeout(() => {
        indicatorDebounce = undefined
        refreshIndicators()
    }, 400)
}

/** Compact breakpoint query; updates only when crossing the breakpoint. */
const compactQuery = window.matchMedia('(width < 600px)')
const compact = ref(compactQuery.matches)
const ready = computed(() => connection.value === 'ready')

/**
 * Load settings and apply locale.
 *
 * @returns Nothing
 */
async function loadSettings(): Promise<void> {
    if (settingsLoaded) {
        return
    }
    try {
        const loaded = await getSettings()
        settingsLoaded = true
        seedAssetSort(loaded.defaultSort, loaded.defaultDirection)
        applySettings(loaded)
    } catch {
        settingsLoaded = false
    }
}

/** 主题过渡类名。 */
const themeTransitionClass = 'px-theme-transition'

/** 主题过渡遮罩是否挂载。 */
const themeScrim = ref(false)
/** 过渡遮罩是否已经淡出。 */
const themeScrimFading = ref(false)

/** 材质切换遮罩是否挂载。 */
const visualsCurtain = ref(false)
/** 材质切换遮罩是否已经淡出。 */
const visualsCurtainFading = ref(false)
/** 材质切换遮罩的收尾计时器。 */
let visualsCurtainTimer: number | undefined
/** 材质切换序号：连续切换时只让最后一次收尾。 */
let visualsToken = 0

/** 主题过渡收尾计时器。 */
let themeTransitionTimer: number | undefined

/**
 * 等待若干动画帧。
 *
 * @param count 帧数
 * @returns 帧结束后完成的 Promise
 */
function nextFrames(count: number): Promise<void> {
    return new Promise((resolve) => {
        let remaining = count
        const tick = (): void => {
            remaining -= 1
            if (remaining <= 0) {
                resolve()
                return
            }
            window.requestAnimationFrame(tick)
        }
        window.requestAnimationFrame(tick)
    })
}

/**
 * 关闭材质切换遮罩。
 *
 * @returns 无
 */
function hideVisualsCurtain(): void {
    if (visualsCurtainTimer !== undefined) {
        window.clearTimeout(visualsCurtainTimer)
        visualsCurtainTimer = undefined
    }
    visualsCurtain.value = false
    visualsCurtainFading.value = false
}

/**
 * 切换高级视觉：先铺纯色底，再改窗口材质，最后淡出。
 *
 * 窗口材质由主进程设置：亚克力 ↔ 不透明之间会有一帧新窗口态尚未合成、
 * 渲染层却已经按新规则上色的空档，直接切换会整窗闪一下。
 * 这里先在渲染层盖一层目标主题的纯色底（不依赖窗口材质），
 * 等窗口属性改完再淡出，闪帧被遮罩吃掉。
 *
 * @param advanced 目标是否为高级视觉
 * @param followSystemScale 是否跟随系统缩放
 * @returns 无
 */
async function switchAdvancedVisuals(advanced: boolean, followSystemScale: boolean): Promise<void> {
    const token = ++visualsToken
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    if (reduced) {
        document.documentElement.dataset['visuals'] = advanced ? 'full' : 'performance'
        await window.picturex.app.applyAppearanceSettings({
            followSystemScale,
            advancedVisuals: advanced,
        })
        hideVisualsCurtain()
        return
    }

    // 1. 先铺纯色底：用目标主题的底色，不依赖窗口材质，任何窗口态下都不透。
    visualsCurtainFading.value = false
    visualsCurtain.value = true
    await nextFrames(2)
    if (token !== visualsToken) {
        return
    }

    // 2. 改渲染层材质标记与窗口材质（主进程透明/亚克力 ↔ 不透明）。
    document.documentElement.dataset['visuals'] = advanced ? 'full' : 'performance'
    await window.picturex.app.applyAppearanceSettings({
        followSystemScale,
        advancedVisuals: advanced,
    })
    if (token !== visualsToken) {
        return
    }

    // 3. 等新窗口态合成完成，再淡出遮罩。
    await nextFrames(2)
    if (token !== visualsToken) {
        return
    }
    visualsCurtainFading.value = true
    visualsCurtainTimer = window.setTimeout(() => {
        if (token === visualsToken) {
            hideVisualsCurtain()
        }
    }, 240)
}

/**
 * 移除主题过渡类并释放遮罩。
 *
 * @returns 无
 */
function endThemeTransition(): void {
    if (themeTransitionTimer !== undefined) {
        window.clearTimeout(themeTransitionTimer)
        themeTransitionTimer = undefined
    }
    document.documentElement.classList.remove(themeTransitionClass)
    themeScrim.value = false
    themeScrimFading.value = false
}

/**
 * 在主题、深浅色、主题色或高级视觉切换时播放一次收口过渡。
 *
 * 先释放遮罩与过渡类，再用两帧让浏览器把新旧颜色状态分开提交：
 * 同一帧里先改 Registry 状态再改 CSS 变量，会同步画出新底色而文字仍是旧颜色，
 * 表现就是切换瞬间闪一下白/黑。两帧之间插入一张淡化遮罩，把这次换色藏起来。
 *
 * @returns 无
 */
function playThemeTransition(): void {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        endThemeTransition()
        return
    }
    const root = document.documentElement
    root.classList.remove(themeTransitionClass)

    // 先铺一层遮罩，等两帧让浏览器提交完这次换色，再挂过渡类并淡出遮罩。
    themeScrimFading.value = false
    themeScrim.value = true

    window.requestAnimationFrame(() => {
        window.requestAnimationFrame(() => {
            root.classList.add(themeTransitionClass)
            themeScrimFading.value = true
            if (themeTransitionTimer !== undefined) {
                window.clearTimeout(themeTransitionTimer)
            }
            themeTransitionTimer = window.setTimeout(() => {
                endThemeTransition()
            }, 380)
        })
    })
}

watch(
    () =>
        [settings.value.theme, settings.value.accentColor, settings.value.advancedVisuals] as const,
    (_next, previous) => {
        // 首次加载设置不是用户切换，不播过渡，避免启动时白闪。
        if (previous === undefined) {
            return
        }
        playThemeTransition()
    },
)

// 插件视图被注销时把当前页拉回相册：入口已消失，不能停在一个无法返回的页面。
watch(
    () => pluginViews.value.map((item) => item.key).join('|'),
    () => {
        if (!allViewComponents.value[view.value]) {
            switchView('albums')
        }
    },
)

/**
 * 应用一份新设置到运行期。
 *
 * @param next 新设置
 * @returns 无
 */
function applySettings(next: Settings): void {
    const previousVisuals = settings.value.advancedVisuals
    settings.value = next
    setLocale(next.language)
    // 菜单与托盘由主进程渲染：不通知就会停留在上一个语言的文案。
    void window.picturex.app.applyLanguage(next.language)
    applyPreferences(next)
    void syncRendererPlugins(next)
    if (next.standaloneViewerEnabled) {
        ensureViewerRenderer()
    } else if (!standaloneFile) {
        // 主窗口关闭独立查看器后立即卸载投放层，避免继续调用已停用的 IPC。
        LocalFileViewer.value = null
        ViewerDropLayer.value = null
        viewerRendererLoaded = false
    }
    void window.picturex.app.applyDeveloperSettings({
        developerMode: next.developerMode,
        debugApiPort: next.debugApiPort,
    })
    if (next.advancedVisuals !== previousVisuals) {
        // 材质切换先铺纯色底再改窗口属性，避免亚克力 ↔ 不透明之间闪一帧。
        void switchAdvancedVisuals(next.advancedVisuals, next.followSystemScale)
    } else {
        document.documentElement.dataset['visuals'] = next.advancedVisuals ? 'full' : 'performance'
        void window.picturex.app.applyAppearanceSettings({
            followSystemScale: next.followSystemScale,
            advancedVisuals: next.advancedVisuals,
        })
    }
    void window.picturex.app.applyWindowSettings({
        closeToTray: next.closeToTray,
        launchAtLogin: next.launchAtLogin,
        startMinimized: next.startMinimized,
    })
    void window.picturex.app.applyNetworkSettings({
        proxyMode: next.proxyMode,
        proxyUrl: next.proxyUrl,
        proxyScope: next.proxyScope,
        proxyModules: { ...next.proxyModules },
    })
    void window.picturex.app.applyExtensionSettings({
        standaloneViewer: next.standaloneViewerEnabled,
    })
}

/**
 * Handle engine connection changes.
 *
 * @param state New state
 * @returns Nothing
 */
function onEngineState(state: EngineConnectionState): void {
    connection.value = state
    if (state === 'ready') {
        void loadSettings()
        refreshIndicators()
        // 图库标签页在用户首次进入前先取回首屏，切过去直接有内容。
        void ensureGlobalTags()
    }
}

/**
 * Switch view.
 *
 * @param next Target view
 * @returns Nothing
 */
function selectView(next: ShellView): void {
    // 侧边栏点击先通知目标页回到自己的首页，再切视图。
    dispatchAppEvent(APP_EVENTS.navHome, next)
    switchView(next)
}

/**
 * Switch the shell view and pick a transition direction from nav order.
 *
 * @param next Target view
 * @returns Nothing
 */
function switchView(next: ShellView): void {
    if (!isShellView(next)) {
        return
    }
    if (next === view.value) {
        return
    }
    const order = [
        ...navItems.map((item) => item.key),
        ...pluginNavItems.value.map((item) => item.key),
    ]
    slideDirection.value = order.indexOf(next) >= order.indexOf(view.value) ? 'forward' : 'back'
    view.value = next
    pushHistory(next)
}

/**
 * 按历史记录切换视图（不写入历史）。
 *
 * @param next 目标视图
 * @returns 无
 */
function applyHistoryView(next: ShellView): void {
    if (next === view.value) {
        return
    }
    const order = navItems.map((item) => item.key)
    slideDirection.value = order.indexOf(next) >= order.indexOf(view.value) ? 'forward' : 'back'
    view.value = next
}

/**
 * Toggle compact layout on breakpoint change.
 *
 * @param event Media query change event
 * @returns Nothing
 */
function onCompactChange(event: MediaQueryListEvent): void {
    compact.value = event.matches
}

/**
 * Switch views when a page requests navigation.
 *
 * @param event Navigation request event
 * @returns Nothing
 */
function onNavigationRequest(event: Event): void {
    const target = (event as CustomEvent<unknown>).detail
    if (typeof target === 'string' && isShellView(target)) {
        switchView(target)
    }
}

/**
 * 接收调试模式开关事件。
 *
 * @param event 自定义事件
 * @returns 无
 */
function onDebugLock(event: Event): void {
    const detail = (event as CustomEvent<{ enabled?: unknown } | undefined>).detail
    debugLocked.value = detail?.enabled === true
}

/**
 * 通知语气到图标名的映射。
 *
 * @param tone 通知语气
 * @returns PxIcon 图标名
 */
function notifyIcon(tone: NotifyEntry['tone']): 'warning' | 'info' {
    return tone === 'error' ? 'warning' : 'info'
}

/**
 * 收到运行时报错时弹出右上角通知。
 *
 * 去重与节流由 errors.ts 负责，这里只把记录压成通知文案；同键通知就地替换，
 * 连续报错不会堆满屏幕。
 *
 * @param event 运行时报错事件
 * @returns 无
 */
function onRuntimeError(event: Event): void {
    const detail = (event as CustomEvent<RuntimeErrorRecord | undefined>).detail
    if (!detail || typeof detail.message !== 'string') {
        return
    }
    const notice = describeRuntimeError(detail, {
        window: t('app.runtimeErrorSource.window'),
        unhandledrejection: t('app.runtimeErrorSource.unhandledrejection'),
        vue: t('app.runtimeErrorSource.vue'),
    })
    notifyError(notice.message, { key: 'runtime-error', detail: notice.detail })
}

/** 卸载鼠标侧键 / Alt+方向键的历史导航监听。 */
let teardownHistory: (() => void) | null = null

onMounted(() => {
    // 全局提示层：界面里上百处原生 title 统一交给同一个浮层渲染。
    teardownTooltip = installTooltipDelegate()
    configureHistory(applyHistoryView)
    initHistory(view.value)
    teardownHistory = installHistoryNavigation()
    unsubscribeState = window.picturex.engine.onState(onEngineState)
    void window.picturex.engine.getState().then(onEngineState)
    unsubscribeOpenFile = window.picturex.app.onOpenFile((file) => {
        openedFile.value = file
    })
    unsubscribeNavigate = window.picturex.app.onNavigate((target) => {
        if (isShellView(target)) {
            switchView(target)
        }
    })
    unsubscribeResume = window.picturex.app.onResume(() => {
        // 软刷新：让页面重新拉数据，而不是重挂组件——重挂会丢滚动位置、筛选与打开的对话框。
        dispatchAppEvent(APP_EVENTS.resume)
    })
    compactQuery.addEventListener('change', onCompactChange)
    window.addEventListener(NAVIGATE_EVENT, onNavigationRequest)
    window.addEventListener(RUNTIME_ERROR_EVENT, onRuntimeError)
    window.addEventListener(APP_EVENTS.debugLock, onDebugLock)
    unsubscribeEngineEvents = window.picturex.engine.onEvent((event) => {
        if (event.type !== 'task.status' && event.type !== 'task.progress') {
            return
        }
        // 任务完成是跨页面结果：用户可能已经在别的页面，用通知而不是页内提示。
        if (event.type === 'task.status' && event.status === 'completed') {
            // 任务会改变相册/图库/任务计数，首页汇总缓存立即失效。
            invalidateResource('dashboard.summary')
            const finished = activeTasks.value.find((task) => task.id === event.taskId)
            if (finished) {
                const albumId = finished.albumId
                notifySuccess(t('tasks.toastCompleted', { name: taskTypeLabel(finished.type) }), {
                    key: 'task-completed',
                    detail: albumId ? t('import.completedHint') : undefined,
                    action: albumId
                        ? {
                              label: t('import.openAlbum'),
                              run: () => openAlbumFromNotification(albumId),
                          }
                        : undefined,
                })
            }
        }
        scheduleIndicatorRefresh()
    })
    refreshIndicators()
    indicatorTimer = window.setInterval(refreshIndicators, 30_000)
})

/**
 * 从通知跳回刚被任务改动的相册。
 *
 * @param albumId 相册 ID
 * @returns 无
 */
function openAlbumFromNotification(albumId: string): void {
    requestOpenAlbumById(albumId)
}

/**
 * 执行通知上的后续动作，并先收起该通知。
 *
 * @param entry 通知
 * @returns 无
 */
function runNotifyAction(entry: NotifyEntry): void {
    const action = entry.action
    if (!action) {
        return
    }
    dismissNotify(entry.id)
    action.run()
}

/**
 * Close the standalone viewer window.
 *
 * @returns Nothing
 */
function closeViewerWindow(): void {
    void window.picturex.window.close()
}

onBeforeUnmount(() => {
    teardownTooltip?.()
    unsubscribeState?.()
    unsubscribeOpenFile?.()
    unsubscribeNavigate?.()
    unsubscribeResume?.()
    unsubscribeEngineEvents?.()
    compactQuery.removeEventListener('change', onCompactChange)
    window.removeEventListener(NAVIGATE_EVENT, onNavigationRequest)
    window.removeEventListener(RUNTIME_ERROR_EVENT, onRuntimeError)
    window.removeEventListener(APP_EVENTS.debugLock, onDebugLock)
    teardownHistory?.()
    teardownHistory = null
    endThemeTransition()
    visualsToken += 1
    hideVisualsCurtain()
    if (indicatorTimer !== undefined) {
        window.clearInterval(indicatorTimer)
        indicatorTimer = undefined
    }
    if (indicatorDebounce !== undefined) {
        window.clearTimeout(indicatorDebounce)
        indicatorDebounce = undefined
    }
})
</script>

<template>
    <PxAppProvider :mode="settings.theme" :accent-color="settings.accentColor">
        <!-- 主题切换遮罩：切换瞬间盖住「新底色 + 旧文字」的那一帧，随后淡出。 -->
        <div
            v-if="themeScrim"
            class="px-theme-scrim"
            :class="{ 'px-theme-scrim--fading': themeScrimFading }"
            aria-hidden="true"
        />
        <!-- 材质切换遮罩：铺目标主题的纯色底，等窗口材质改完再淡出。 -->
        <div
            v-if="visualsCurtain"
            class="px-visuals-curtain"
            :class="{ 'px-visuals-curtain--fading': visualsCurtainFading }"
            aria-hidden="true"
        />
        <component
            :is="LocalFileViewer"
            v-if="standaloneFile && LocalFileViewer"
            :file="standaloneFile"
            @close="closeViewerWindow"
        />
        <div v-else-if="standaloneFile" class="viewer-boot" />
        <div v-else class="shell" :class="{ 'shell--glow': settings.advancedVisuals }">
            <PxTitleBar :context="t(`nav.${view}`)" />

            <div class="shell__body" :class="{ 'shell__body--compact': compact }">
                <PxNav :view="view" :compact="compact" @select="selectView" />

                <main class="shell__main">
                    <Transition :name="`px-view-${slideDirection}`" mode="out-in">
                        <KeepAlive :max="8">
                            <component
                                :is="activeView"
                                :key="view"
                                class="shell__page"
                                v-bind="activeViewProps"
                                v-on="activeViewListeners"
                            />
                        </KeepAlive>
                    </Transition>
                </main>
            </div>

            <component
                :is="LocalFileViewer"
                v-if="openedFile && LocalFileViewer"
                :file="openedFile"
                @close="openedFile = null"
            />
            <component :is="ViewerDropLayer" v-if="ViewerDropLayer" />

            <!-- 任务入口：只在有进行中任务时出现，点开进入任务页。 -->
            <button
                v-if="activeTasks.length > 0 && view !== 'tasks'"
                type="button"
                class="task-fab"
                :aria-label="t('tasks.fabLabel', { count: activeTasks.length })"
                :title="t('tasks.fabLabel', { count: activeTasks.length })"
                @click="switchView('tasks')"
            >
                <PxIcon name="tasks" :size="20" />
                <span class="task-fab__count">{{ activeTasks.length }}</span>
            </button>
        </div>

        <DebugLockOverlay v-if="debugLocked" @unlock="debugLocked = false" />

        <TransitionGroup tag="div" name="px-notify" class="notify" role="status" aria-live="polite">
            <div
                v-for="entry in notifications"
                :key="entry.id"
                class="notify__item"
                :class="`notify__item--${entry.tone}`"
            >
                <PxIcon class="notify__icon" :name="notifyIcon(entry.tone)" :size="16" />
                <div class="notify__body">
                    <p class="notify__message">{{ entry.message }}</p>
                    <p v-if="entry.detail" class="notify__detail">{{ entry.detail }}</p>
                    <PxButton
                        v-if="entry.action"
                        class="notify__action"
                        size="small"
                        @click="runNotifyAction(entry)"
                    >
                        {{ entry.action.label }}
                    </PxButton>
                </div>
                <PxIconButton
                    class="notify__close"
                    type="text"
                    size="small"
                    :label="t('common.close')"
                    @click="dismissNotify(entry.id)"
                >
                    <PxIcon name="close" :size="12" />
                </PxIconButton>
            </div>
        </TransitionGroup>
    </PxAppProvider>
</template>

<style scoped>
.viewer-boot {
    position: fixed;
    inset: 0;
    background: var(--px-color-media-stage);
}

.shell {
    position: relative;
    display: flex;
    flex-direction: column;
    height: 100%;
    background: var(--px-color-bg-2);
    color: var(--px-color-text-1);
    isolation: isolate;
}
/*
 * 高级视觉：整个窗口铺一层玻璃底色，窗口材质（Windows 亚克力 / macOS vibrancy）从它后面透出来。
 * 标题栏与导航都在这一层之上，两者交界不会再露出 1px 的未着色缝隙。
 */
.shell--glow {
    background: var(--px-material-thin-bg);
}

/*
 * 内容区是一张半透明圆角卡片：四周留出 8px 玻璃缝，圆角因此是「卡片自己的角」，
 * 而不是被裁掉一块的边——既有圆角，也不会出现缺角或描边白线。
 */
.shell--glow .shell__body:not(.shell__body--compact) .shell__main {
    margin: 0;
    /* 只圆左上角，其余三角保持直角，和标题栏/导航贴边。 */
    border-radius: var(--px-radius-24) 0 0 0;
    /* 内容区只做浅染色：卡片、对话框都是半透明的，这里再压到 60% 以上材质就看不见了。 */
    background: color-mix(in srgb, var(--px-color-bg-1) 62%, transparent);
    box-shadow: none;
}

/*
 * 窄屏（移动形态）：标题栏、内容与底栏共用同一层背景。
 *
 * 内容区在桌面是一张圆角卡片；窄屏没有侧栏分隔，再画一张卡片就会在
 * 标题栏下方出现一条色差缝。这里让内容完全透明，背景材质与颜色只由外壳决定。
 */
.shell__body--compact .shell__main {
    border-radius: 0;
    background: transparent;
    box-shadow: none;
}

/*
 * 标题栏与导航不再各自铺一层材质：它们与外壳共用同一层玻璃底色，
 * 自身透明即可。两层同色玻璃叠在一起会在交界处显出色差，读起来就是一条白色接缝；
 * 背景模糊由系统窗口材质（亚克力 / vibrancy）在窗口层面完成，这里不再重复 blur。
 */
/* 侧边栏与标题栏共用外壳玻璃；移动端悬浮底栏除外，它自己是一块独立玻璃。 */
.shell--glow .titlebar,
.shell--glow .nav:not(.nav--compact) {
    border-color: var(--px-material-hairline);
    background: transparent;
}

/*
 * 网格卡片只做染色与描边，不进材质层，也不加投影。
 * 通过自定义属性交给卡片自己消费：父级不再穿透子组件内部类。
 */
.shell--glow {
    --album-card-hairline: var(--px-material-hairline);
    --album-card-surface: color-mix(in srgb, var(--px-color-bg-1) 70%, transparent);
}

.shell__body {
    display: flex;
    flex: 1;
    min-height: 0;
    background: transparent;
}

.shell__body--compact {
    flex-direction: column-reverse;
}

/* 底部栏改为悬浮胶囊后，内容区留出安全区。 */
/*
 * 窄屏底栏浮在内容之上，但内容必须能滚到它上方：
 * 底部留出「底栏高度 52 + 上下间距」，最后一行不会被胶囊挡住。
 */
.shell__body--compact .shell__main {
    padding-block-end: calc(52px + var(--px-space-24));
}

/* 相册详情里底栏已滑出屏幕，不再为它留白。 */
html[data-album-open='true'] .shell__body--compact .shell__main {
    padding-block-end: var(--px-space-8);
}

.shell__main {
    position: relative;
    display: flex;
    flex: 1;
    min-width: 0;
    min-height: 0;
    flex-direction: column;
    overflow: hidden;
    background: var(--px-color-bg-1);
}

.shell__page {
    display: flex;
    flex: 1;
    min-width: 0;
    min-height: 0;
    flex-direction: column;
}

.px-view-forward-enter-active,
.px-view-forward-leave-active,
.px-view-back-enter-active,
.px-view-back-leave-active {
    transition:
        opacity var(--px-motion-base) var(--px-ease-standard),
        transform var(--px-motion-slow) var(--px-ease-emphasized);
}

.px-view-forward-leave-active,
.px-view-back-leave-active {
    transition-duration: var(--px-motion-fast), var(--px-motion-fast);
}

.px-view-forward-enter-from {
    opacity: 0;
    transform: translate3d(18px, 0, 0);
}

.px-view-forward-leave-to {
    opacity: 0;
    transform: translate3d(-14px, 0, 0);
}

.px-view-back-enter-from {
    opacity: 0;
    transform: translate3d(-18px, 0, 0);
}

.px-view-back-leave-to {
    opacity: 0;
    transform: translate3d(14px, 0, 0);
}

@media (prefers-reduced-motion: reduce) {
    .px-view-forward-enter-active,
    .px-view-forward-leave-active,
    .px-view-back-enter-active,
    .px-view-back-leave-active {
        transition: opacity var(--px-motion-fast) linear;
    }

    .px-view-forward-enter-from,
    .px-view-forward-leave-to,
    .px-view-back-enter-from,
    .px-view-back-leave-to {
        transform: none;
    }
}

.shell__body:not(.shell__body--compact) .shell__main {
    overflow: hidden;
    border-start-start-radius: var(--px-radius-24);
    box-shadow: inset 0 0 0 1px var(--px-color-border-subtle);
}

.shell__body:not(.shell__body--compact) .nav {
    border-inline-end: 0;
}

/*
 * 右上角通知堆叠：悬浮在内容之上，不占布局，也不拦截点击。
 * 顶部让开自绘标题栏，右侧留 12px 玻璃缝。
 */
.notify {
    position: fixed;
    /* 压在查看器覆盖层、拖放层与右键菜单之上：报错通知必须始终可见。 */
    z-index: var(--px-z-toast);
    inset-block-start: calc(var(--px-titlebar-height) + var(--px-space-8));
    inset-inline-end: var(--px-space-12);
    display: flex;
    width: min(360px, calc(100vw - var(--px-space-24)));
    flex-direction: column;
    gap: var(--px-space-8);
    pointer-events: none;
}

.notify__item {
    display: flex;
    align-items: flex-start;
    gap: var(--px-space-8);
    padding: var(--px-space-12);
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-12);
    background: var(--px-material-thick-bg);
    box-shadow: var(--px-shadow-3);
    color: var(--px-color-text-1);
    /* 通知本体仍可交互，但容器整体不拦截点击：悬浮层绝不能挡住下面的按钮。 */
    pointer-events: auto;
    backdrop-filter: blur(var(--px-material-base-blur)) saturate(var(--px-material-saturate));
}

/* 性能模式关掉毛玻璃，回落实色表面，避免文字糊在背景上。 */
html[data-visuals='performance'] .notify__item {
    background: var(--px-color-bg-1);
    backdrop-filter: none;
}

/* 系统不支持 backdrop-filter 时同样回落实色。 */
@supports not (backdrop-filter: blur(var(--px-media-blur-thin))) {
    .notify__item {
        background: var(--px-color-bg-1);
    }
}

.notify__icon {
    flex: 0 0 auto;
    margin-top: var(--px-space-2);
}

.notify__body {
    display: flex;
    flex: 1;
    min-width: 0;
    flex-direction: column;
    gap: var(--px-space-2);
}

.notify__message {
    margin: 0;
    font-size: var(--px-font-size-14);
    font-weight: var(--px-font-weight-medium);
    line-height: var(--px-line-height-normal);
    overflow-wrap: anywhere;
}

.notify__action {
    align-self: flex-start;
    margin-block-start: var(--px-space-4);
}

.notify__detail {
    margin: 0;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-normal);
    overflow-wrap: anywhere;
}

.notify__close {
    flex: 0 0 auto;
    margin-block: calc(var(--px-space-2) * -1) calc(var(--px-space-2) * -1);
    margin-inline-end: calc(var(--px-space-4) * -1);
}

.notify__item--error .notify__icon {
    color: var(--px-color-danger-fg);
}

.notify__item--success .notify__icon {
    color: var(--px-color-success-fg);
}

.notify__item--info .notify__icon {
    color: var(--px-color-brand);
}

/* 进入右上方滑入，退出向右淡出；多条之间用位移补位。 */
.px-notify-enter-active,
.px-notify-leave-active {
    transition:
        opacity var(--px-motion-base) var(--px-ease-standard),
        transform var(--px-motion-slow) var(--px-ease-emphasized);
}

.px-notify-leave-active {
    position: absolute;
    inset-inline: 0;
}

.px-notify-enter-from {
    opacity: 0;
    transform: translate3d(16px, 0, 0) scale(0.98);
}

.px-notify-leave-to {
    opacity: 0;
    transform: translate3d(16px, 0, 0) scale(0.98);
}

.px-notify-move {
    transition: transform var(--px-motion-base) var(--px-ease-standard);
}

@media (prefers-reduced-motion: reduce) {
    .px-notify-enter-active,
    .px-notify-leave-active,
    .px-notify-move {
        transition: opacity var(--px-motion-fast) linear;
    }

    .px-notify-enter-from,
    .px-notify-leave-to {
        transform: none;
    }
}

@media (max-width: 599px) {
    .notify {
        inset-inline-end: var(--px-space-8);
        width: calc(100vw - var(--px-space-16));
    }
}

/*
 * 任务悬浮入口：右下角圆形按钮，数量用右上角小角标表示。
 * 只在存在进行中任务时渲染，不占布局，也不遮挡查看器（查看器 z-index 更高）。
 */
.task-fab {
    position: fixed;
    z-index: var(--px-z-sticky);
    right: var(--px-space-24);
    bottom: var(--px-space-24);
    display: inline-flex;
    width: var(--px-control-h-lg);
    height: var(--px-control-h-lg);
    align-items: center;
    justify-content: center;
    border: 1px solid var(--px-material-hairline);
    border-radius: var(--px-radius-full);
    background: var(--px-material-thick-bg);
    box-shadow: var(--px-shadow-3);
    color: var(--px-color-brand);
    cursor: pointer;
    backdrop-filter: blur(var(--px-material-thick-blur)) saturate(var(--px-material-saturate));
    -webkit-backdrop-filter: blur(var(--px-material-thick-blur))
        saturate(var(--px-material-saturate));
    -webkit-app-region: no-drag;
}

.task-fab:hover {
    border-color: var(--px-color-brand);
    background: var(--px-color-bg-1);
}

.task-fab:focus-visible {
    outline: 2px solid var(--px-color-brand);
    outline-offset: 2px;
}

.task-fab__count {
    position: absolute;
    top: -4px;
    right: -4px;
    min-width: 18px;
    padding: 0 5px;
    border-radius: var(--px-radius-full);
    background: var(--px-color-brand);
    color: var(--px-color-text-on-accent);
    font-size: var(--px-font-size-11);
    font-variant-numeric: tabular-nums;
    line-height: 18px;
    text-align: center;
}

html[data-visuals='performance'] .task-fab {
    background: var(--px-color-bg-1);
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
}
</style>
