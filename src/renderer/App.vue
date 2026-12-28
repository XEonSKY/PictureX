<script setup lang="ts">
import { APP_EVENTS, appEventDetail, dispatchAppEvent } from './util/app-events'
import {
    computed,
    defineAsyncComponent,
    defineComponent,
    nextTick,
    onBeforeUnmount,
    onMounted,
    ref,
    shallowRef,
    watch,
} from 'vue'
import type { Component, ShallowRef } from 'vue'
import type { OpenFileRequest, Settings } from './contracts'
import { defaultSettings } from './contracts/defaults'
import PxIcon from './design-system/components/PxIcon.vue'
import { AppShell } from './shell'
import type { AppNavItem, AppViewContribution } from './shell'
import DebugLockOverlay from './components/DebugLockOverlay.vue'
import PxTitleBar from './components/PxTitleBar.vue'
const DashboardView = defineAsyncComponent(() => import('./views/DashboardView.vue'))
// 非首屏页面（首页、任务、消息、许可证、设置）按需加载：静态导入会让它们的代码与词条进入首屏包。
const HomeView = defineAsyncComponent(() => import('./views/HomeView.vue'))
const LicenseView = defineAsyncComponent(() => import('./views/LicenseView.vue'))
const MessagesView = defineAsyncComponent(() => import('./views/MessagesView.vue'))
const SettingsView = defineAsyncComponent(() => import('./views/SettingsView.vue'))
const TasksView = defineAsyncComponent(() => import('./views/TasksView.vue'))
import { beginRendererBootstrap, type RendererBootstrapOutcome } from './util/bootstrap'
import { markBoot } from './util/boot-timing'
import { ensureGlobalTags } from './util/global-tags'
import { describeRuntimeError, RUNTIME_ERROR_EVENT, type RuntimeErrorRecord } from './util/errors'
import { notifyError, notifyInfo, notifySuccess } from './util/notify'
import { seedAssetSort } from './util/asset-sort'
import { setLocale, t } from './util/i18n'
import { refreshMessagesUnread } from './util/messages-store'
import { ingestKernelEvent, onKernelEventGap } from './util/kernel-store'
import { applyPreferences } from './util/preferences'
import {
    isShellView,
    NAVIGATE_EVENT,
    requestOpenAlbumById,
    type ShellView,
} from './util/navigation'
import { pixivViews } from './pixiv/module'
import { setVisualsMode } from './util/visuals.ts'
import { refreshTaskIndicator, useTaskIndicator } from './util/task-indicator'
import {
    configureHistory,
    initHistory,
    installHistoryNavigation,
    pushHistory,
} from './util/history'
import { taskTypeLabel } from './components/tasks/task-format'
import { installTooltipDelegate } from './util/tooltip-delegate'
import { invalidateResource } from './util/resource'
import { resetPageScroll } from './util/use-nav-home'
import { readLastView, saveLastView } from './util/last-view'

/** 全局提示层的卸载函数。 */
let teardownTooltip: (() => void) | null = null

const kernelReady = ref(false)
const view = ref<ShellView>(readLastView(window.localStorage, isShellView))
watch(view, (next) => {
    saveLastView(window.localStorage, next, isShellView)
})

/** 当前视图贡献；视图未注册时回退到相册页。 */
const activeViewEntry = computed(
    () => viewMap.value.get(view.value) ?? viewMap.value.get('albums') ?? null,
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

/** 独立查看器组件；首次渲染后按需加载。 */
const LocalFileViewer = shallowRef<Component | null>(null)
/** 窗口级拖拽投放提示层；与独立查看器同包按需加载。 */
const ViewerDropLayer = shallowRef<Component | null>(null)
/** 是否已发起查看器加载，避免重复 import。 */
let viewerRendererLoaded = false

/**
 * 按需加载独立查看器渲染层。
 *
 * 独立窗口必须立即加载，否则会先渲染主界面；主窗口始终加载投放层。
 *
 * @returns 无
 */
function ensureViewerRenderer(): void {
    if (viewerRendererLoaded) {
        return
    }
    viewerRendererLoaded = true
    void import('./viewer')
        .then((module) => {
            LocalFileViewer.value = module.LocalFileViewer
            ViewerDropLayer.value = module.ViewerDropLayer
        })
        .catch((error: unknown) => {
            console.error('[viewer] viewer renderer failed to load', error)
        })
}

// 独立查看器窗口必须立即加载查看器组件；主窗口的拖放层等外壳就绪后再加载，避免与首屏争抢。
if (standaloneFile) {
    ensureViewerRenderer()
}

let unsubscribeOpenFile: (() => void) | undefined
let unsubscribeNavigate: (() => void) | undefined
let unsubscribeResume: (() => void) | undefined
let unsubscribeEngineEvents: (() => void) | undefined
let unsubscribeKernelGap: (() => void) | undefined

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
 * 任务结束/异常类事件触发的消息未读防抖刷新；任务进度本身走归一化 store 增量补丁。
 *
 * @returns 无
 */
function scheduleUnreadRefresh(): void {
    if (indicatorDebounce !== undefined) {
        window.clearTimeout(indicatorDebounce)
    }
    indicatorDebounce = window.setTimeout(() => {
        indicatorDebounce = undefined
        void refreshMessagesUnread()
    }, 400)
}

/** Compact breakpoint query; updates only when crossing the breakpoint. */
const compactQuery = window.matchMedia('(width < 600px)')
const compact = ref(compactQuery.matches)
const ready = computed(() => kernelReady.value)

/** 生效的高级视觉：低资源模式等价于关闭材质与重效果。 */
const effectiveAdvancedVisuals = computed(
    () => settings.value.advancedVisuals && !settings.value.lowResourceMode,
)

/** 相册详情是否打开；窄屏时用来隐藏底栏。 */
const albumOpen = ref(false)

/**
 * 内置页面贡献。
 *
 * 内置页面与 Pixiv 模块视图在这里统一组装成视图表：侧栏项、页面组件、
 * 注入参数与事件都从同一份数据读取。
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

/** 当前全部可用视图：内置页面 + 启用后的 Pixiv 内置模块视图。 */
const allViews = computed<readonly AppViewContribution[]>(() => [
    ...builtinViews,
    ...pixivViews.value.map((item) => ({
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
])

/** 视图 key 到视图贡献的映射。 */
const viewMap = computed<ReadonlyMap<string, AppViewContribution>>(
    () => new Map(allViews.value.map((entry) => [entry.key, entry])),
)

/** 外壳导航项：过滤隐藏页面并按 order 升序排列。 */
const navItems = computed<readonly AppNavItem[]>(() =>
    allViews.value
        .flatMap((entry) => (entry.nav ? [{ ...entry.nav, key: entry.key }] : []))
        .filter((item) => item.hidden !== true)
        .sort((left, right) => (left.order ?? 0) - (right.order ?? 0)),
)

/**
 * 初始语言包、设置与主题的并行引导。
 *
 * main.ts 在创建应用前已启动同一实例；这里只消费结果，不再串行等待。
 */
const bootstrap = beginRendererBootstrap()

/** Theme/antdv Provider 加载失败时的透传壳：仍渲染插槽，避免整窗空白。 */
const ProviderPassthrough = defineComponent({
    name: 'PxProviderPassthrough',
    inheritAttrs: false,
    setup(_props, { slots }) {
        return () => slots.default?.()
    },
})

/** 主题 Provider 组件：与语言包、设置并行按需加载，避免把 antdv 主题运行时压进首屏静态包。 */
const appProvider: ShallowRef<Component | null> = shallowRef(null)

/** 主题 Provider 的加载任务；失败时退回透传壳。 */
const themeProviderReady: Promise<void> = import('./design-system/components/PxAppProvider.vue')
    .then((module) => {
        appProvider.value = module.default
        markBoot('theme.ready')
    })
    .catch((error: unknown) => {
        console.error('[app] theme provider failed to load', error)
        appProvider.value = ProviderPassthrough
        markBoot('theme.failed')
    })

/**
 * 引导完成：应用主题/语言/设置并放行真实外壳与首批视图数据。
 *
 * @param outcome 引导结果（设置读取失败时为默认值）
 * @returns 无
 */
function finishBootstrap(outcome: RendererBootstrapOutcome<Settings>): void {
    if (outcome.settingsLoaded) {
        seedAssetSort(outcome.settings.defaultSort, outcome.settings.defaultDirection)
        applySettings(outcome.settings, { initial: true })
    }
    // 等主题 Provider 也落地后再替换骨架，保证首帧外壳主题正确且无 antdv 默认样式闪烁。
    void themeProviderReady.then(() => {
        if (appProvider.value === null) {
            appProvider.value = ProviderPassthrough
        }
        markBoot('shell.ready')
        kernelReady.value = true
    })
}

void bootstrap.ready.then(finishBootstrap).catch((error: unknown) => {
    // 引导任务内部已吞掉语言/设置失败；这里只兜底未知异常，仍放行默认外壳避免卡在骨架。
    console.error('[app] renderer bootstrap failed', error)
    kernelReady.value = true
})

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
        try {
            setVisualsMode(advanced ? 'full' : 'performance')
            await window.picturex.app.applyAppearanceSettings({
                followSystemScale,
                advancedVisuals: advanced,
            })
        } catch (error) {
            console.error('[app] switch advanced visuals failed', error)
        } finally {
            hideVisualsCurtain()
        }
        return
    }

    let fadeScheduled = false
    try {
        // 1. 先铺纯色底：用目标主题的底色，不依赖窗口材质，任何窗口态下都不透。
        visualsCurtainFading.value = false
        visualsCurtain.value = true
        await nextFrames(2)
        if (token !== visualsToken) {
            return
        }

        // 2. 改渲染层材质标记与窗口材质（主进程透明/亚克力 ↔ 不透明）。
        setVisualsMode(advanced ? 'full' : 'performance')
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
        fadeScheduled = true
        visualsCurtainTimer = window.setTimeout(() => {
            if (token === visualsToken) {
                hideVisualsCurtain()
            }
        }, 240)
    } catch (error) {
        console.error('[app] switch advanced visuals failed', error)
    } finally {
        // 失败或提前返回时只有最后一次切换负责收起遮罩，避免整窗被主题色永久盖住。
        if (!fadeScheduled && token === visualsToken) {
            hideVisualsCurtain()
        }
    }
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

/**
 * 应用一份新设置到运行期。
 *
 * 首次应用（启动引导）直接落到目标状态：材质与视觉档位一次性同步，
 * 不铺切换遮罩、不等动画帧；后续用户修改才播放过渡。
 *
 * @param next 新设置
 * @param options initial 表示启动首次应用
 * @returns 无
 */
function applySettings(next: Settings, options: { initial?: boolean } = {}): void {
    const previous = settings.value
    const initial = options.initial === true || !settingsAppliedOnce
    const themeChanged = next.theme !== previous.theme
    // 低资源模式与关闭高级视觉等价：都强制走性能档（无亚克力/重效果，查看器降档）。
    const previousAdvanced = previous.advancedVisuals && !previous.lowResourceMode
    const nextAdvanced = next.advancedVisuals && !next.lowResourceMode
    const advancedChanged = nextAdvanced !== previousAdvanced
    // 只有明暗主题真的变化才播全屏遮罩；材质切换由 switchAdvancedVisuals 的遮罩负责，避免两层叠加。
    themeTransitionPending = !initial && themeChanged
    settings.value = next
    settingsAppliedOnce = true

    if (next.language !== previous.language) {
        setLocale(next.language)
        // 菜单与托盘由主进程渲染：不通知就会停留在上一个语言的文案。
        void window.picturex.app.applyLanguage(next.language)
    }
    applyPreferences(next)

    if (
        next.developerMode !== previous.developerMode ||
        next.debugApiPort !== previous.debugApiPort
    ) {
        void window.picturex.app.applyDeveloperSettings({
            developerMode: next.developerMode,
            debugApiPort: next.debugApiPort,
        })
    }

    setVisualsMode(nextAdvanced ? 'full' : 'performance')
    if (advancedChanged) {
        if (initial) {
            // 启动首次应用：外壳尚未显示，直接同步目标材质，省掉两层遮罩与 4 帧等待。
            void window.picturex.app
                .applyAppearanceSettings({
                    followSystemScale: next.followSystemScale,
                    advancedVisuals: nextAdvanced,
                })
                .catch((error: unknown) => {
                    console.error('[app] apply appearance settings failed', error)
                })
        } else {
            // 材质切换先铺纯色底再改窗口属性，避免亚克力 ↔ 不透明之间闪一帧。
            void switchAdvancedVisuals(nextAdvanced, next.followSystemScale)
        }
    } else if (next.followSystemScale !== previous.followSystemScale) {
        void window.picturex.app.applyAppearanceSettings({
            followSystemScale: next.followSystemScale,
            advancedVisuals: nextAdvanced,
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
 * 首屏进入就绪：引导已完成，这里发起首批数据加载与非关键预热。
 *
 * @returns 无
 */
function onKernelReady(): void {
    refreshIndicators()
    // CS-08：非当前视图必需的数据与查看器拖放层放到首帧之后，避免和首批资产查询争抢启动窗口。
    window.requestAnimationFrame(() => {
        window.setTimeout(() => {
            void ensureGlobalTags()
            ensureViewerRenderer()
        }, 0)
    })
}

// 引导完成（语言包 + 设置并行就绪）后放行视图；骨架期间不发起任何数据请求。
watch(ready, (value, previous) => {
    if (value && previous === false) {
        markBoot('views.start')
        onKernelReady()
    }
})

/**
 * 侧边栏选择视图：切换后通知目标页回到自己的首页。
 *
 * 信号必须在 KeepAlive 完成激活之后再发：缓存页失活时会解绑导航监听，
 * 先发后切会让深层的模块页面错过这次复位。滚动位置由主壳按页面根节点兜底，
 * 这样不依赖模块自己暴露滚动容器。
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
    const order = [...viewMap.value.keys()]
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
    const order = [...viewMap.value.keys()]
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
 * 收到运行时报错时弹出简短提示。
 *
 * 去重与节流由 errors.ts 负责，这里只把记录压成提示文案；完整错误同时经
 * console 转发写入主进程控制台与桌面日志，前端不再自绘通知卡片。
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
    unsubscribeOpenFile = window.picturex.app.onOpenFile((file) => {
        // 用户可能在外壳就绪前就拖入文件：确保查看器渲染层已经开始加载。
        ensureViewerRenderer()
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
            ingestKernelEvent(event)
            return
        }
        if (event.type === 'engine.ready') {
            refreshIndicators()
            ingestKernelEvent(event)
            return
        }
        if (event.type !== 'task.status' && event.type !== 'task.progress') {
            ingestKernelEvent(event)
            return
        }
        // 任务完成是跨页面结果：用户可能已经在别的页面，用通知而不是页内提示。
        const finished =
            event.type === 'task.status' && event.status === 'completed'
                ? activeTasks.value.find((task) => task.id === event.taskId)
                : undefined
        if (event.type === 'task.status' && event.status === 'completed') {
            // 任务会改变相册/图库/任务计数，首页汇总缓存立即失效。
            invalidateResource('dashboard.summary')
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
        // 进度与状态先以增量补丁写入归一化 store；仅终态触发一次消息未读刷新。
        ingestKernelEvent(event)
        if (
            event.type === 'task.status' &&
            event.status !== 'running' &&
            event.status !== 'pending'
        ) {
            scheduleUnreadRefresh()
        }
    })
    unsubscribeKernelGap = onKernelEventGap(() => {
        // revision 缺口意味着漏收了事件：种子重拉并对当前视图做一次失效重读。
        refreshIndicators()
        invalidateResource('dashboard.summary')
        invalidateResource('home.albums.firstPage')
        dispatchAppEvent(APP_EVENTS.libraryChanged, { kind: 'asset.field', albumId: 0 })
    })
    // 指标与消息刷新已在 onKernelReady 内首次调用，这里不再重复请求。
})

/**
 * 从通知跳回刚被任务改动的相册。
 *
 * @param albumId 相册 ID
 * @returns 无
 */
function openAlbumFromNotification(albumId: number): void {
    requestOpenAlbumById(albumId)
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
    if (indicatorDebounce !== undefined) {
        window.clearTimeout(indicatorDebounce)
        indicatorDebounce = undefined
    }
    teardownTooltip?.()
    unsubscribeOpenFile?.()
    unsubscribeNavigate?.()
    unsubscribeResume?.()
    unsubscribeEngineEvents?.()
    unsubscribeKernelGap?.()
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
})
</script>

<template>
    <!-- 引导完成前保持与 index.html 同款静态外壳骨架：不渲染任何业务组件，也不发数据请求。 -->
    <div v-if="!ready" class="px-boot-shell" aria-hidden="true">
        <div class="px-boot-side"><div class="px-boot-bar"></div></div>
        <div class="px-boot-main"><div class="px-boot-card"></div></div>
    </div>
    <component
        :is="appProvider"
        v-else-if="appProvider"
        :mode="settings.theme"
        :accent-color="settings.accentColor"
    >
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
            :class="{ 'app-glow-vars': effectiveAdvancedVisuals }"
            :view="view"
            :view-component="activeView"
            :view-props="activeViewProps"
            :view-listeners="activeViewListeners"
            :nav-items="navItems"
            :nav-label="t('nav.main')"
            :compact="compact"
            :nav-concealed="albumOpen"
            :slide-direction="slideDirection"
            :glow="effectiveAdvancedVisuals"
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
    </component>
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
