<script setup lang="ts">
import { APP_EVENTS, appEventDetail, dispatchAppEvent } from '@picturex/renderer/lib/app-events'
import {
    computed,
    defineAsyncComponent,
    nextTick,
    onBeforeUnmount,
    onMounted,
    ref,
    shallowRef,
    watch,
} from 'vue'
import type { Component } from 'vue'
import type { EngineConnectionState, OpenFileRequest, Settings } from '@picturex/contracts'
import { defaultSettings } from '@picturex/contracts'
import { PxAppProvider, PxButton, PxIcon, PxIconButton } from '@xeonsky/app-ui'
import { AppShell } from '@xeonsky/app-shell'
import type { AppViewContribution } from '@xeonsky/app-shell'
import DebugLockOverlay from '@picturex/renderer/components/DebugLockOverlay.vue'
import UpdateReadyDialog from '@picturex/renderer/components/UpdateReadyDialog.vue'
import PxTitleBar from '@picturex/renderer/components/PxTitleBar.vue'
import DashboardView from './views/DashboardView.vue'
import HomeView from './views/HomeView.vue'
// 非首屏页面按需加载：任务、消息、许可证与设置都不是打开应用的第一站，
// 静态导入会让它们的代码与词条进入首屏包。
const LicenseView = defineAsyncComponent(() => import('./views/LicenseView.vue'))
const MessagesView = defineAsyncComponent(() => import('./views/MessagesView.vue'))
const SettingsView = defineAsyncComponent(() => import('./views/SettingsView.vue'))
const TasksView = defineAsyncComponent(() => import('./views/TasksView.vue'))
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
    requestOpenAlbumById,
    type ShellView,
} from '@picturex/renderer/lib/navigation'
import { pluginSettingsPanels, pluginViews } from '@picturex/renderer/lib/plugin-registry'
import { appRegistry } from './lib/app-registry'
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
import { resetPageScroll } from '@picturex/renderer/lib/use-nav-home'

/** 全局提示层的卸载函数。 */
let teardownTooltip: (() => void) | null = null

const connection = ref<EngineConnectionState>('connecting')
const view = ref<ShellView>('dashboard')

/** 当前视图贡献；视图未注册时回退到相册页。 */
const activeViewEntry = computed(
    () =>
        appRegistry.viewMap.value.get(view.value) ??
        appRegistry.viewMap.value.get('albums') ??
        null,
)

/**
 * 当前挂载的页面组件与注入。
 *
 * 页面仍放在 KeepAlive 里：切走再切回时保留筛选、滚动位置与已加载列表。
 * 页面根节点直接承担 `.app-shell__page` 的 flex 布局；外层不能再包一层随 key 重建的 wrapper，
 * 否则 KeepAlive 实例会跟着销毁，缓存等于没有。各页面在 onDeactivated 里收起自己的浮层。
 */
const activeView = computed<Component>(() => activeViewEntry.value?.component ?? HomeView)
const activeViewProps = computed<Record<string, unknown>>(
    () => activeViewEntry.value?.props?.() ?? {},
)
const activeViewListeners = computed<Record<string, (...args: unknown[]) => void>>(
    () => activeViewEntry.value?.listeners?.() ?? {},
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

/** 悬浮按钮进度环的周长（半径 21 的圆）。 */
const FAB_RING_LENGTH = 2 * Math.PI * 21

/**
 * 进行中任务的整体进度百分比。
 *
 * 按任务总量加权；全部任务都没有总量（例如等待中的任务）时返回 null，
 * 悬浮按钮据此显示不确定态的旋转环，而不是假装 0%。
 */
const fabPercent = computed<number | null>(() => {
    let done = 0
    let total = 0
    for (const task of activeTasks.value) {
        if (task.total > 0) {
            done += Math.min(task.progress, task.total)
            total += task.total
        }
    }
    return total > 0 ? Math.round((done / total) * 100) : null
})

/** 进度环的描边长度：不确定态留一小段弧旋转。 */
const fabArc = computed<number>(() =>
    fabPercent.value === null
        ? FAB_RING_LENGTH * 0.22
        : Math.max(FAB_RING_LENGTH * 0.02, (FAB_RING_LENGTH * fabPercent.value) / 100),
)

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
        // 任务状态变化后重新评估轮询间隔：开始跑任务就切到短间隔，跑完自动退避。
        scheduleIndicatorTick()
    }, 400)
}

/**
 * 安排下一次指标轮询。
 *
 * 有进行中的任务时短间隔刷新，空闲时退避到两分钟：事件驱动之外再兜一层，
 * 但不再让空闲窗口每 30 秒拉一次任务列表。
 *
 * @returns 无
 */
function scheduleIndicatorTick(): void {
    if (indicatorTimer !== undefined) {
        window.clearTimeout(indicatorTimer)
    }
    const delay = activeTasks.value.length > 0 ? 10_000 : 120_000
    indicatorTimer = window.setTimeout(() => {
        refreshIndicators()
        scheduleIndicatorTick()
    }, delay)
}

/** Compact breakpoint query; updates only when crossing the breakpoint. */
const compactQuery = window.matchMedia('(width < 600px)')
const compact = ref(compactQuery.matches)
const ready = computed(() => connection.value === 'ready')

/** 相册详情是否打开；窄屏时用来隐藏底栏。 */
const albumOpen = ref(false)

/**
 * 内置页面贡献。
 *
 * 内置页面与插件页面共用同一个注册表：侧栏项、页面组件、注入参数与事件
 * 都从同一份贡献里读取，宿主不再为内置页面维护第二套映射。
 */
const builtinViews: AppViewContribution[] = [
    {
        key: 'dashboard',
        component: DashboardView,
        nav: { label: () => t('nav.dashboard'), icon: 'home', order: 0 },
        props: () => ({ ready: ready.value }),
        listeners: () => viewListeners.dashboard ?? {},
    },
    {
        key: 'albums',
        component: HomeView,
        nav: { label: () => t('nav.albums'), icon: 'folder', order: 10 },
        props: () => ({ ready: ready.value }),
        listeners: () => viewListeners.albums ?? {},
    },
    {
        key: 'messages',
        component: MessagesView,
        nav: { label: () => t('nav.messages'), icon: 'message', order: 20, hidden: true },
        listeners: () => viewListeners.messages ?? {},
    },
    {
        key: 'tasks',
        component: TasksView,
        nav: { label: () => t('nav.tasks'), icon: 'tasks', order: 30, hidden: true },
    },
    {
        key: 'license',
        component: LicenseView,
        nav: { label: () => t('nav.license'), icon: 'info', order: 40, hidden: true },
        listeners: () => viewListeners.license ?? {},
    },
    {
        key: 'settings',
        component: SettingsView,
        nav: {
            label: () => t('nav.settings'),
            icon: 'settings',
            order: 50,
            section: 'footer',
        },
        props: () => ({ ready: ready.value }),
        listeners: () => viewListeners.settings ?? {},
    },
]

appRegistry.register({ id: 'builtin', views: builtinViews })

/** 把渲染层插件贡献映射进通用外壳注册表。 */
watch(
    [pluginViews, pluginSettingsPanels],
    () => {
        appRegistry.register({
            id: 'plugins',
            views: pluginViews.value.map((item) => ({
                key: item.key,
                component: item.component,
                nav:
                    item.icon !== undefined || item.iconComponent !== undefined
                        ? {
                              label: () => t(item.labelKey),
                              icon: item.icon,
                              iconComponent: item.iconComponent,
                              order: item.order,
                          }
                        : null,
                props: () => ({ ready: ready.value }),
            })),
            settingsPanels: pluginSettingsPanels.value.map((panel) => ({
                key: `${panel.category}/${panel.key}`,
                label: () => t(panel.labelKey),
                labelKey: panel.labelKey,
                group: panel.group,
                category: panel.category,
                component: panel.component,
                order: panel.order,
                enabled: panel.enabled
                    ? (context?: unknown) => panel.enabled?.(context as Settings) ?? true
                    : undefined,
            })),
        })
    },
    { immediate: true },
)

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

/** 是否已经应用过一次设置；首次加载不播过渡，避免启动白闪。 */
let settingsAppliedOnce = false
/** 下一次设置写入是否真的需要主题过渡；只有明暗模式或材质变化才置位。 */
let themeTransitionPending = false

watch(
    [
        () => settings.value.theme,
        () => settings.value.accentColor,
        () => settings.value.advancedVisuals,
    ],
    () => {
        if (!themeTransitionPending) {
            return
        }
        themeTransitionPending = false
        playThemeTransition()
    },
)

// 插件视图被注销时把当前页拉回相册：入口已消失，不能停在一个无法返回的页面。
watch(
    () => pluginViews.value.map((item) => item.key).join('|'),
    () => {
        if (!appRegistry.hasView(view.value)) {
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
    const previous = settings.value
    const themeChanged = next.theme !== previous.theme
    const advancedChanged = next.advancedVisuals !== previous.advancedVisuals
    // 只有明暗主题真的变化才播全屏遮罩；材质切换由 switchAdvancedVisuals 的遮罩负责，避免两层叠加。
    themeTransitionPending = settingsAppliedOnce && themeChanged
    settings.value = next
    settingsAppliedOnce = true

    if (next.language !== previous.language) {
        setLocale(next.language)
        // 菜单与托盘由主进程渲染：不通知就会停留在上一个语言的文案。
        void window.picturex.app.applyLanguage(next.language)
    }
    applyPreferences(next)

    if (next.pixivEnabled !== previous.pixivEnabled) {
        void syncRendererPlugins(next)
    }

    if (next.standaloneViewerEnabled !== previous.standaloneViewerEnabled) {
        if (next.standaloneViewerEnabled) {
            ensureViewerRenderer()
        } else if (!standaloneFile) {
            // 主窗口关闭独立查看器后立即卸载投放层，避免继续调用已停用的 IPC。
            LocalFileViewer.value = null
            ViewerDropLayer.value = null
            viewerRendererLoaded = false
        }
        void window.picturex.app.applyExtensionSettings({
            standaloneViewer: next.standaloneViewerEnabled,
        })
    }

    if (
        next.developerMode !== previous.developerMode ||
        next.debugApiPort !== previous.debugApiPort
    ) {
        void window.picturex.app.applyDeveloperSettings({
            developerMode: next.developerMode,
            debugApiPort: next.debugApiPort,
        })
    }

    document.documentElement.dataset['visuals'] = next.advancedVisuals ? 'full' : 'performance'
    if (advancedChanged) {
        // 材质切换先铺纯色底再改窗口属性，避免亚克力 ↔ 不透明之间闪一帧。
        void switchAdvancedVisuals(next.advancedVisuals, next.followSystemScale)
    } else if (next.followSystemScale !== previous.followSystemScale) {
        void window.picturex.app.applyAppearanceSettings({
            followSystemScale: next.followSystemScale,
            advancedVisuals: next.advancedVisuals,
        })
    }

    if (
        next.closeToTray !== previous.closeToTray ||
        next.launchAtLogin !== previous.launchAtLogin ||
        next.startMinimized !== previous.startMinimized
    ) {
        void window.picturex.app.applyWindowSettings({
            closeToTray: next.closeToTray,
            launchAtLogin: next.launchAtLogin,
            startMinimized: next.startMinimized,
        })
    }

    if (
        next.proxyMode !== previous.proxyMode ||
        next.proxyProtocol !== previous.proxyProtocol ||
        next.proxyHost !== previous.proxyHost ||
        next.proxyPort !== previous.proxyPort ||
        next.proxyScope !== previous.proxyScope ||
        JSON.stringify(next.proxyModules) !== JSON.stringify(previous.proxyModules)
    ) {
        void window.picturex.app.applyNetworkSettings({
            proxyMode: next.proxyMode,
            proxyProtocol: next.proxyProtocol,
            proxyHost: next.proxyHost,
            proxyPort: next.proxyPort,
            proxyScope: next.proxyScope,
            proxyModules: { ...next.proxyModules },
        })
    }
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
 * 侧边栏选择视图：切换后通知目标页回到自己的首页。
 *
 * 信号必须在 KeepAlive 完成激活之后再发：缓存页失活时会解绑导航监听，
 * 先发后切会让深层的插件页面错过这次复位。滚动位置由主壳按页面根节点兜底，
 * 这样不依赖插件自己暴露滚动容器。
 *
 * @param next 目标视图
 * @returns 无
 */
function selectView(next: ShellView): void {
    switchView(next)
    void nextTick(() => {
        dispatchAppEvent(APP_EVENTS.navHome, next)
        void resetPageScroll(() => findViewPage(next))
    })
}

/**
 * 找到当前视图的页面根节点。
 *
 * 页面切换过渡期间新旧根节点可能同时存在，按 data-view 精确定位目标页，
 * 避免把滚动复位作用到正在离场的旧页面。
 *
 * @param view 目标视图键
 * @returns 页面根节点；尚未挂载时为 null
 */
function findViewPage(view: ShellView, scope: ParentNode = document): HTMLElement | null {
    for (const node of scope.querySelectorAll<HTMLElement>('.app-shell__page')) {
        if (node.dataset['view'] === view) {
            return node
        }
    }
    return null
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
    const order = [...appRegistry.viewMap.value.keys()]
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
    const order = [...appRegistry.viewMap.value.keys()]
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

/**
 * 同步相册详情状态：窄屏时外壳据此隐藏底栏。
 *
 * @param event 相册开关事件
 * @returns 无
 */
function onAlbumOpen(event: Event): void {
    albumOpen.value = appEventDetail<'px:album-open'>(event)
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
    window.addEventListener(APP_EVENTS.albumOpen, onAlbumOpen)
    unsubscribeEngineEvents = window.picturex.engine.onEvent((event) => {
        if (event.type === 'library.changed') {
            // 图库写操作来自任意窗口/查看器：这里统一失效跨页汇总，并通知当前视图重读。
            invalidateResource('dashboard.summary')
            invalidateResource('home.albums.firstPage')
            dispatchAppEvent(APP_EVENTS.libraryChanged, {
                kind: event.kind,
                albumId: event.albumId,
            })
            return
        }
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
    scheduleIndicatorTick()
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
    window.removeEventListener(APP_EVENTS.albumOpen, onAlbumOpen)
    teardownHistory?.()
    teardownHistory = null
    endThemeTransition()
    visualsToken += 1
    hideVisualsCurtain()
    if (indicatorTimer !== undefined) {
        window.clearTimeout(indicatorTimer)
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
        <AppShell
            v-else
            :class="{ 'app-glow-vars': settings.advancedVisuals }"
            :view="view"
            :view-component="activeView"
            :view-props="activeViewProps"
            :view-listeners="activeViewListeners"
            :nav-items="appRegistry.navItems.value"
            :nav-label="t('nav.main')"
            :compact="compact"
            :nav-concealed="albumOpen"
            :slide-direction="slideDirection"
            :glow="settings.advancedVisuals"
            @select="selectView"
        >
            <template #titlebar>
                <PxTitleBar :context="t(`nav.${view}`)" />
            </template>

            <template #overlay>
                <component
                    :is="LocalFileViewer"
                    v-if="openedFile && LocalFileViewer"
                    :file="openedFile"
                    @close="openedFile = null"
                />
                <component :is="ViewerDropLayer" v-if="ViewerDropLayer" />
            </template>

            <template #floating>
                <!-- 任务入口：只在有进行中任务时出现，点开进入任务页。 -->
                <button
                    v-if="activeTasks.length > 0 && view !== 'tasks'"
                    type="button"
                    class="task-fab"
                    :class="{ 'task-fab--indeterminate': fabPercent === null }"
                    :aria-label="t('tasks.fabLabel', { count: activeTasks.length })"
                    :title="t('tasks.fabLabel', { count: activeTasks.length })"
                    @click="switchView('tasks')"
                >
                    <!-- 进度环直接反映任务整体进度：不用点开就能看出跑到哪了。 -->
                    <svg class="task-fab__ring" viewBox="0 0 48 48" aria-hidden="true">
                        <circle class="task-fab__track" cx="24" cy="24" r="21" />
                        <circle
                            class="task-fab__arc"
                            cx="24"
                            cy="24"
                            r="21"
                            :stroke-dasharray="`${fabArc} ${FAB_RING_LENGTH}`"
                        />
                    </svg>
                    <!-- 能算进度就显示百分比，算不出来才退回一个会转的刷新图标。 -->
                    <span class="task-fab__glyph">
                        <template v-if="fabPercent !== null">
                            <span class="task-fab__percent">{{ fabPercent }}</span>
                            <span class="task-fab__unit" aria-hidden="true">%</span>
                        </template>
                        <PxIcon v-else name="refresh" :size="20" />
                    </span>
                    <span class="task-fab__count">{{ activeTasks.length }}</span>
                </button>
            </template>
        </AppShell>

        <DebugLockOverlay v-if="debugLocked" @unlock="debugLocked = false" />
        <UpdateReadyDialog />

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

/* 高级视觉下把材质描边与表面色交给相册卡片自己消费。 */
.app-glow-vars {
    --album-card-hairline: var(--px-material-hairline);
    --album-card-surface: color-mix(in srgb, var(--px-color-bg-1) 70%, transparent);
}

/* 标题栏与外壳共用同一层玻璃底色，避免交界处出现色差接缝。 */
.app-glow-vars .titlebar {
    border-color: var(--px-material-hairline);
    background: transparent;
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

/* 进度环：轨道常显，弧线按整体进度增长；未知进度时旋转一小段弧。 */
.task-fab__ring {
    position: absolute;
    width: 100%;
    height: 100%;
    transform: rotate(-90deg);
    pointer-events: none;
}

.task-fab__track {
    fill: none;
    stroke: var(--px-color-border-subtle);
    stroke-width: 2.5;
    opacity: 0.7;
}

.task-fab__arc {
    fill: none;
    stroke: var(--px-color-brand);
    stroke-width: 2.5;
    stroke-linecap: round;
    transition: stroke-dasharray 400ms var(--px-ease-standard);
}

.task-fab__percent {
    font-size: var(--px-font-size-12);
    font-variant-numeric: tabular-nums;
    font-weight: 600;
    line-height: 1;
}

.task-fab__unit {
    font-size: var(--px-font-size-11);
    line-height: 1;
    opacity: 0.7;
    transform: translateY(-2px);
}

.task-fab--indeterminate .task-fab__ring {
    animation: task-fab-spin 1200ms linear infinite;
}

.task-fab__glyph {
    display: inline-flex;
    align-items: center;
    justify-content: center;
}

@keyframes task-fab-spin {
    to {
        transform: rotate(270deg);
    }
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

@media (prefers-reduced-motion: reduce) {
    .task-fab--indeterminate .task-fab__ring {
        animation: none;
    }

    .task-fab__arc {
        transition: none;
    }
}
</style>
