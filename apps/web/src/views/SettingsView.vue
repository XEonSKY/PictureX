<script setup lang="ts">
import {
    computed,
    defineAsyncComponent,
    onActivated,
    onBeforeUnmount,
    onDeactivated,
    onMounted,
    reactive,
    ref,
    watch,
} from 'vue'
import type { Settings } from '@picturex/contracts'
import { defaultSettings } from '@picturex/contracts'
import { PxIcon, PxIconButton, PxPageHeader, PxStatePanel } from '@xeonsky/app-ui'
const InferenceEnginePanel = defineAsyncComponent(
    () => import('@picturex/renderer/components/InferenceEnginePanel.vue'),
)
const ModelManager = defineAsyncComponent(
    () => import('@picturex/renderer/components/ModelManager.vue'),
)
const SystemPanel = defineAsyncComponent(
    () => import('@picturex/renderer/components/SystemPanel.vue'),
)
const UpdatePanel = defineAsyncComponent(
    () => import('@picturex/renderer/components/UpdatePanel.vue'),
)
const SettingsAboutPanel = defineAsyncComponent(
    () => import('@picturex/renderer/components/settings/SettingsAboutPanel.vue'),
)
const SettingsAppearancePanel = defineAsyncComponent(
    () => import('@picturex/renderer/components/settings/SettingsAppearancePanel.vue'),
)
const SettingsBrowsingPanel = defineAsyncComponent(
    () => import('@picturex/renderer/components/settings/SettingsBrowsingPanel.vue'),
)
import SettingsCategoryNav from '@picturex/renderer/components/settings/SettingsCategoryNav.vue'
const SettingsDeveloperPanel = defineAsyncComponent(
    () => import('@picturex/renderer/components/settings/SettingsDeveloperPanel.vue'),
)
const SettingsDiagnosticsPanel = defineAsyncComponent(
    () => import('@picturex/renderer/components/settings/SettingsDiagnosticsPanel.vue'),
)
const SettingsIndexPanel = defineAsyncComponent(
    () => import('@picturex/renderer/components/settings/SettingsIndexPanel.vue'),
)
const SettingsKeybindingsPanel = defineAsyncComponent(
    () => import('@picturex/renderer/components/settings/SettingsKeybindingsPanel.vue'),
)
const SettingsNetworkPanel = defineAsyncComponent(
    () => import('@picturex/renderer/components/settings/SettingsNetworkPanel.vue'),
)
const SettingsPluginsPanel = defineAsyncComponent(
    () => import('@picturex/renderer/components/settings/SettingsPluginsPanel.vue'),
)
const SettingsStoragePanel = defineAsyncComponent(
    () => import('@picturex/renderer/components/settings/SettingsStoragePanel.vue'),
)
const SettingsViewerPanel = defineAsyncComponent(
    () => import('@picturex/renderer/components/settings/SettingsViewerPanel.vue'),
)
const SettingsWindowPanel = defineAsyncComponent(
    () => import('@picturex/renderer/components/settings/SettingsWindowPanel.vue'),
)
import { getSettings, getSystemInfo, saveSettings } from '@picturex/renderer/lib/engine'
import { setLocale, t } from '@picturex/renderer/lib/i18n'
import { consumePendingSettingsCategory } from '@picturex/renderer/lib/navigation'
import packageInfo from '../../package.json'
import { appRegistry } from '../lib/app-registry'
import { registerKeymapScope } from '@picturex/renderer/lib/keymap-scope'
import { describeIpcError } from '@picturex/renderer/lib/ipc-error'
import { createSerialTask } from '@picturex/renderer/lib/serial-task'
import { resetScrollTop, useNavHome } from '@picturex/renderer/lib/use-nav-home'

/**
 * 插件设置面板。
 *
 * 外置插件的设置面板先进入通用外壳注册表，设置页再从注册表读取；
 * 内置设置分区仍由本页维护，但插件与内置能力共享同一套贡献模型。
 */
const pluginSettingsPanels = computed(() =>
    appRegistry.settingsPanels.value.map((panel) => ({
        key: panel.key,
        labelKey: panel.labelKey ?? '',
        group: panel.group,
        category: panel.category,
        component: panel.component,
        order: panel.order,
        enabled: panel.enabled
            ? (settings: Settings) => panel.enabled?.(settings) ?? true
            : undefined,
    })),
)

/** 内置设置分区标识。 */
type BuiltinSettingsCategory =
    | 'appearance'
    | 'browsing'
    | 'index'
    | 'inference'
    | 'network'
    | 'storage'
    | 'window'
    | 'keybindings'
    | 'plugins'
    | 'viewer'
    | 'developer'
    | 'system'

/** 设置分区标识：内置或插件注册。 */
type SettingsCategory = string

/** 内置分类导航的展示顺序：从高频外观、浏览到低频的开发者与系统。 */
const builtinCategories: readonly BuiltinSettingsCategory[] = [
    'appearance',
    'browsing',
    'index',
    'inference',
    'network',
    'storage',
    'window',
    'keybindings',
    'plugins',
    'viewer',
    'developer',
    'system',
]

/** 当前可见分类：内置按模块开关过滤，插件分类按面板 enabled 过滤。 */
const visibleCategories = computed<readonly SettingsCategory[]>(() => {
    const builtin = builtinCategories.filter((item) => {
        if (item === 'viewer') {
            return draft.standaloneViewerEnabled
        }
        return true
    })
    const plugin = pluginSettingsPanels.value
        .filter((panel) => panel.enabled?.(draft) ?? true)
        .map((panel) => panel.category)
    return [...new Set<string>([...builtin, ...plugin])]
})

/** 分类导航项：标签按当前语言即时求值。 */
const categoryItems = computed<readonly { id: string; label: string }[]>(() =>
    visibleCategories.value.map((item) => ({
        id: item,
        label: t(categoryLabelKey(item)),
    })),
)

/**
 * 取分类标题语言键：插件面板自带，内置按约定拼接。
 *
 * @param id 分类标识
 * @returns 语言键
 */
function categoryLabelKey(id: string): string {
    return (
        pluginSettingsPanels.value.find((panel) => panel.category === id)?.labelKey ||
        `settings.category.${id}`
    )
}

/** 当前分类下由插件注册的面板。 */
const activePluginPanel = computed(
    () => pluginSettingsPanels.value.find((panel) => panel.category === category.value) ?? null,
)

/** 侧边栏条目：普通分区，或带子项的可折叠扩展分组。 */
interface SettingsNavItem {
    /** 分区或分组标识 */
    readonly id: string
    /** 展示文案 */
    readonly label: string
    /** 分组标记 */
    readonly kind?: 'group'
    /** 分组的子项 */
    readonly items?: readonly SettingsNavItem[]
}

/** 桌面侧边栏条目：「插件」分组收纳插件页、插件设置面板与独立查看器。 */
const navItems = computed<readonly SettingsNavItem[]>(() => {
    const item = (id: SettingsCategory): SettingsNavItem => ({
        id,
        label: t(categoryLabelKey(id)),
    })
    const main: BuiltinSettingsCategory[] = [
        'appearance',
        'browsing',
        'index',
        'inference',
        'network',
        'storage',
        'window',
        'keybindings',
    ]
    // 兼容旧插件仍在用的 'extensions' 分组标记，统一收进「插件」分组。
    const pluginGroupIds = [
        ...new Set(
            pluginSettingsPanels.value
                .filter((panel) => panel.group === 'plugins' || panel.group === 'extensions')
                .filter((panel) => panel.enabled?.(draft) ?? true)
                .map((panel) => panel.category),
        ),
    ]
    return [
        ...main.map(item),
        {
            id: 'plugins',
            label: t(categoryLabelKey('plugins')),
            kind: 'group',
            items: [
                ...pluginGroupIds.map(item),
                ...(draft.standaloneViewerEnabled ? [item('viewer')] : []),
            ],
        },
        item('developer'),
        item('system'),
    ]
})

/** 窄屏分区列表的图标：与侧边栏保持同一套映射。 */
const sectionIcons = {
    appearance: 'picture',
    browsing: 'grid',
    index: 'search',
    inference: 'sparkle',
    network: 'cloud',
    storage: 'storage',
    window: 'window',
    keybindings: 'key',
    plugins: 'extension',
    viewer: 'viewer',
    developer: 'developer',
    system: 'info',
} as const

/** 分区图标名联合类型。 */
type SectionIcon = (typeof sectionIcons)[keyof typeof sectionIcons] | 'settings'

/**
 * 取分区图标名。
 *
 * @param id 分区标识
 * @returns 图标名
 */
function categoryIconOf(id: string): SectionIcon {
    return (sectionIcons as Record<string, SectionIcon>)[id] ?? 'settings'
}

/** 组件属性。 */
const props = defineProps<{
    /** 引擎是否就绪。 */
    ready: boolean
}>()

/** 组件事件。 */
const emit = defineEmits<{
    /** 设置变更后回传最新值。 */
    updated: [settings: Settings]
}>()

/** 正在编辑的设置草稿；默认值由契约生成。 */
const draft = reactive<Settings>(structuredClone(defaultSettings))

/** 当前选中的设置分区。 */
const category = ref<SettingsCategory>('appearance')

// 模块被关闭或插件被禁用时，若正停留在对应分区就退回插件页，避免出现无法返回的空面板。
watch(visibleCategories, (categories) => {
    if (!categories.includes(category.value)) {
        category.value = 'plugins'
        mobileList.value = false
    }
})

/** 整页滚动容器，切换分区时回到顶部。 */
const scroller = ref<HTMLElement | null>(null)

/** 引擎未就绪时的占位版本号，实际值由引擎上报。 */
/** 关于页的版本兜底：直接取包版本，系统信息读取失败时也不会显示旧版本号。 */
const FALLBACK_VERSION: string = packageInfo.version

/** 引擎上报的版本号，用于关于分区。 */
const version = ref(FALLBACK_VERSION)

/** 引擎上报的数据目录，用于存储分区。 */
const dataDir = ref('')

/** 设置加载状态。 */
const loading = ref(true)
/** 设置加载或保存错误。 */
const error = ref<string | null>(null)
/** 设置是否已加载完成。 */
const loaded = ref(false)
/** 是否处于窄屏形态（<840）：设置主页改为分区列表。 */
const compact = ref(window.matchMedia('(width < 840px)').matches)
/** 窄屏下是否停在分区列表主页。 */
const mobileList = ref(true)

/** 窄屏断点监听；窗口变宽后自动回到桌面两栏布局。 */
const compactQuery = window.matchMedia('(width < 840px)')

/** 侧边栏宽度上限与下限。 */
const NAV_MIN_WIDTH = 240
const NAV_MAX_WIDTH = 480
/** 桌面侧边栏宽度，可通过右边缘拖拽调整。 */
const navWidth = ref(320)

/**
 * 从导航右边缘开始调整侧边栏宽度。
 *
 * @param event 指针按下事件
 * @returns 无
 */
function startResize(event: PointerEvent): void {
    if (event.button !== 0) {
        return
    }
    const startX = event.clientX
    const startWidth = navWidth.value
    const onMove = (moveEvent: PointerEvent): void => {
        const next = startWidth + moveEvent.clientX - startX
        navWidth.value = Math.min(NAV_MAX_WIDTH, Math.max(NAV_MIN_WIDTH, next))
    }
    const stop = (): void => {
        window.removeEventListener('pointermove', onMove)
        document.body.style.cursor = ''
        document.body.style.userSelect = ''
    }
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', stop, { once: true })
}

/**
 * 断点变化时同步窄屏标记。
 *
 * @param event 媒体查询事件
 * @returns 无
 */
function onCompactChange(event: MediaQueryListEvent): void {
    compact.value = event.matches
}

/** 防抖自动保存定时器。 */
let saveTimer: ReturnType<typeof setTimeout> | undefined
/** 最近一次保存成功的设置快照。 */
let savedSnapshot = ''
/** 最近一次立即生效字段的快照键。 */
let previewKey = ''

/** 推理引擎绑定值，供推理分区面板使用。 */
const inferenceEngine = computed(() => draft.inferenceEngine)

/** 推理设备绑定值，供推理分区面板使用。 */
const inferenceDevice = computed(() => draft.inferenceDevice)

/** 分区说明文案。 */
const categoryHint = computed(() => t(`settings.category.${category.value}.hint`))

/**
 * 构建设置草稿的结构化克隆副本。
 *
 * 响应式代理无法跨 IPC 边界传递，因此载荷必须是普通对象。
 *
 * @returns 普通设置对象
 */
function snapshot(): Settings {
    return JSON.parse(JSON.stringify(draft)) as Settings
}

/**
 * 构建需要立即生效字段的快照键。
 *
 * @param value 设置值
 * @returns 稳定的键
 */
function previewKeyOf(value: Settings): string {
    return JSON.stringify({
        theme: value.theme,
        language: value.language,
        advancedVisuals: value.advancedVisuals,
        accentColor: value.accentColor,
        followSystemScale: value.followSystemScale,
        developerMode: value.developerMode,
        debugApiPort: value.debugApiPort,
        confirmBeforeDelete: value.confirmBeforeDelete,
        closeToTray: value.closeToTray,
        launchAtLogin: value.launchAtLogin,
        startMinimized: value.startMinimized,
        proxyMode: value.proxyMode,
        proxyProtocol: value.proxyProtocol,
        proxyHost: value.proxyHost,
        proxyPort: value.proxyPort,
        proxyScope: value.proxyScope,
        proxyModules: value.proxyModules,
    })
}

/** 预览应用防抖定时器：连续输入时只把最后一份草稿同步到外壳。 */
let previewTimer: number | undefined
/** 最近一次即时生效的外观字段：主题、主题色与高级视觉。 */
let previewTheme: Settings['theme'] = 'system'
let previewAccent = ''
let previewVisuals = true

/**
 * 延迟应用外壳级预览设置。
 *
 * 每个字符都同步预览会让代理地址这类长文本触发几十次 IPC（含重建会话代理），
 * 这里合并成 200ms 一次，输入停顿后才真正生效。
 *
 * @returns 无
 */
function schedulePreview(): void {
    if (previewTimer !== undefined) {
        window.clearTimeout(previewTimer)
    }
    previewTimer = window.setTimeout(() => {
        previewTimer = undefined
        applyPreview()
    }, 200)
}

/** 立即应用主题、语言与外壳级设置。 */
function applyPreview(): void {
    const next = snapshot()
    const key = previewKeyOf(next)
    if (key === previewKey) {
        return
    }
    previewKey = key
    emit('updated', next)
}

/**
 * 合并子面板回传的设置字段补丁。
 *
 * @param patch 设置字段补丁
 * @returns 无
 */
function patchDraft(patch: Partial<Settings>): void {
    Object.assign(draft, patch)
}

/**
 * 应用子面板请求的分区跳转；窄屏下直接进入详情，不停在分区列表。
 *
 * @param id 目标分区标识
 * @returns 无
 */
function navigateFromPanel(id: string): void {
    mobileList.value = false
    selectCategory(id)
}

/**
 * 应用推理引擎选择，并重置执行设备。
 *
 * @param value 引擎标识
 * @returns 无
 */
function setInferenceEngine(value: Settings['inferenceEngine']): void {
    draft.inferenceEngine = value
    draft.inferenceDevice = 'auto'
}

/**
 * 应用执行设备选择。
 *
 * @param value 设备标识
 * @returns 无
 */
function setInferenceDevice(value: string): void {
    draft.inferenceDevice = value
}

/**
 * 读取设置。 */
async function load(): Promise<void> {
    loading.value = true
    error.value = null
    try {
        const settings = await getSettings()
        previewTheme = settings.theme
        previewAccent = settings.accentColor
        previewVisuals = settings.advancedVisuals
        Object.assign(draft, settings)
        savedSnapshot = JSON.stringify(settings)
        previewKey = previewKeyOf(settings)
        loaded.value = true
        emit('updated', settings)
        void getSystemInfo()
            .then((info) => {
                version.value = info.version
                dataDir.value = info.dataDir
            })
            .catch(() => {
                version.value = FALLBACK_VERSION
            })
    } catch (caught) {
        error.value = describeIpcError(caught, t('settings.loadFailed'))
    } finally {
        loading.value = false
    }
}

/**
 * 自动保存当前设置草稿。
 *
 * 连续改动会高频触发：保存必须串行，否则响应乱序时 `savedSnapshot` 与语言切换
 * 会用上一次的结果覆盖当前状态。运行期间的新改动合并为「结束后再保存一次」。
 */
const serialSave = createSerialTask(async () => {
    if (!loaded.value) {
        return
    }
    const payload = snapshot()
    if (JSON.stringify(payload) === savedSnapshot) {
        return
    }
    try {
        const settings = await saveSettings(payload)
        savedSnapshot = JSON.stringify(settings)
        error.value = null
        setLocale(settings.language)
        emit('updated', settings)
    } catch (caught) {
        error.value = describeIpcError(caught, t('settings.saveFailed'))
    }
})

/**
 * 触发一次自动保存。
 *
 * @returns 本次（或排队中的下一次）保存完成
 */
function autoSave(): Promise<void> {
    return serialSave()
}

/** 把内容区滚回顶部；切换分区后避免停在上一分区的滚动位置。 */
function scrollToTop(): void {
    scroller.value?.scrollTo({ top: 0 })
}

/**
 * 切换设置分区。
 *
 * @param next 目标分区
 * @returns 无
 */
function selectCategory(next: SettingsCategory): void {
    if (category.value === next) {
        return
    }
    category.value = next
    scrollToTop()
}

/**
 * 分类导航切换：导航组件只认字符串标识，这里收敛回分区联合类型。
 *
 * @param id 目标分区标识
 * @returns 无
 */
function selectCategoryById(id: string): void {
    selectCategory(id as SettingsCategory)
}

/**
 * 侧边栏选择分类：窄屏选择后自动收起覆盖层。
 *
 * @param id 目标分区标识
 * @returns 无
 */
function selectCategoryFromNav(id: string): void {
    mobileList.value = false
    selectCategoryById(id)
}

/**
 * 判断键盘事件是否发生在可编辑控件或弹出层里。
 *
 * @param event 键盘事件
 * @returns 是否需要让出方向键
 */
function isEditing(event: KeyboardEvent): boolean {
    const target = event.target
    if (!(target instanceof HTMLElement)) {
        return false
    }
    if (target.closest('.ant-select-dropdown')) {
        return true
    }
    return target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)
}

/**
 * 分区导航的键盘切换：左右方向键在分类之间循环移动。
 *
 * @param event 键盘事件
 * @returns 是否消费了本次按键
 */
function onKeydown(event: KeyboardEvent): boolean {
    if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) {
        return false
    }
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') {
        return false
    }
    if (isEditing(event)) {
        return false
    }
    const delta = event.key === 'ArrowLeft' ? -1 : 1
    const visible = visibleCategories.value
    const index = visible.indexOf(category.value)
    const next = visible[(index + delta + visible.length) % visible.length]
    if (next === undefined) {
        return false
    }
    event.preventDefault()
    selectCategory(next)
    return true
}

watch(
    () => props.ready,
    (ready) => {
        if (ready && !loaded.value) {
            void load()
        }
    },
    { immediate: true },
)

watch(
    draft,
    () => {
        if (!loaded.value) {
            return
        }
        // 主题、主题色与高级视觉立即生效：外观开关要即时可见，等 200ms 防抖会像「点了没反应」。
        const { theme, accentColor, advancedVisuals } = draft
        if (
            theme !== previewTheme ||
            accentColor !== previewAccent ||
            advancedVisuals !== previewVisuals
        ) {
            previewTheme = theme
            previewAccent = accentColor
            previewVisuals = advancedVisuals
            if (previewTimer !== undefined) {
                window.clearTimeout(previewTimer)
                previewTimer = undefined
            }
            applyPreview()
            return
        }
        schedulePreview()
        if (saveTimer) {
            clearTimeout(saveTimer)
        }
        saveTimer = setTimeout(() => {
            void autoSave()
        }, 350)
    },
    { deep: true },
)

/**
 * 应用外部请求的分区，例如从消息页跳转过来。
 *
 * @returns 无
 */
function consumePendingCategory(): void {
    const pending = consumePendingSettingsCategory()
    if (pending !== null && visibleCategories.value.includes(pending as SettingsCategory)) {
        category.value = pending as SettingsCategory
        // 从消息页跳到具体分区：窄屏直接进入该分区，不要停在列表主页。
        mobileList.value = false
    }
}

/** 键位作用域的释放函数；页面失活时解绑。 */
let unregisterKeymap: (() => void) | null = null

/** 把方向键作用域压入栈；重复调用只保留一个。 */
function bindKeymap(): void {
    unregisterKeymap?.()
    unregisterKeymap = registerKeymapScope(onKeydown)
}

// 侧栏点击「设置」：回到默认分类第一项；窄屏同时回到分区列表，并清掉滚动位置。
useNavHome({
    view: 'settings',
    reset: () => {
        category.value = 'appearance'
        mobileList.value = true
        return resetScrollTop(() => scroller.value)
    },
})

onMounted(() => {
    bindKeymap()
    consumePendingCategory()
    compactQuery.addEventListener('change', onCompactChange)
})

onActivated(() => {
    // 缓存页重新激活时恢复左/右方向键作用域，并补做离开期间的分区跳转请求。
    bindKeymap()
    consumePendingCategory()
})

onDeactivated(() => {
    unregisterKeymap?.()
    unregisterKeymap = null
})

onBeforeUnmount(() => {
    compactQuery.removeEventListener('change', onCompactChange)
    unregisterKeymap?.()
    unregisterKeymap = null
    if (previewTimer !== undefined) {
        window.clearTimeout(previewTimer)
        previewTimer = undefined
        applyPreview()
    }
    if (saveTimer) {
        clearTimeout(saveTimer)
        void autoSave()
    }
})
</script>

<template>
    <section class="settings">
        <!-- 宽屏：二级侧边栏整页等高，分类常驻，正文独立滚动。 -->
        <SettingsCategoryNav
            v-if="!compact"
            class="settings__nav"
            variant="rail"
            :items="navItems"
            :model-value="category"
            :label="t('settings.title')"
            :style="{ flexBasis: `${navWidth}px`, width: `${navWidth}px` }"
            @update:model-value="selectCategoryFromNav"
        />
        <div
            v-if="!compact"
            class="settings__resizer"
            role="separator"
            aria-orientation="vertical"
            :aria-valuenow="navWidth"
            :aria-valuemin="NAV_MIN_WIDTH"
            :aria-valuemax="NAV_MAX_WIDTH"
            :title="t('settings.resizeHint')"
            @pointerdown="startResize"
            @dblclick="navWidth = 320"
        />

        <div ref="scroller" v-px-scrollbar class="settings__pane">
            <div class="settings__container">
                <PxPageHeader
                    :title="t('settings.title')"
                    :subtitle="compact && mobileList ? t('settings.subtitle') : categoryHint"
                >
                    <!-- 窄屏详情页：返回键与标题同一行，回到分区列表。 -->
                    <template v-if="compact && !mobileList" #leading>
                        <PxIconButton
                            class="settings__back"
                            type="text"
                            :label="t('common.back')"
                            @click="mobileList = true"
                        >
                            <PxIcon name="chevron-left" :size="20" />
                        </PxIconButton>
                    </template>
                </PxPageHeader>

                <PxStatePanel
                    v-if="error && !loaded"
                    :retry-text="t('common.retry')"
                    tone="error"
                    :title="t('settings.loadFailed')"
                    :message="error"
                    @retry="load"
                />
                <PxStatePanel v-else-if="loading" tone="loading" :title="t('common.loading')" />

                <!-- 窄屏主页：设置板块列表，点进去才显示分区内容。 -->
                <div v-else-if="compact && mobileList" class="settings__sections">
                    <button
                        v-for="item in categoryItems"
                        :key="item.id"
                        type="button"
                        class="settings__section"
                        @click="selectCategoryFromNav(item.id)"
                    >
                        <PxIcon
                            class="settings__section-icon"
                            :name="categoryIconOf(item.id)"
                            :size="20"
                        />
                        <span class="settings__section-label">{{ item.label }}</span>
                        <PxIcon class="settings__section-arrow" name="chevron-right" :size="16" />
                    </button>
                </div>

                <div v-else class="settings__body">
                    <div class="settings__content">
                        <p v-if="error" class="settings__error" role="alert">{{ error }}</p>

                        <Transition name="settings-swap" mode="out-in">
                            <div :key="category" class="settings__grid">
                                <template v-if="category === 'appearance'">
                                    <SettingsAppearancePanel
                                        :settings="draft"
                                        @change="patchDraft"
                                    />
                                </template>

                                <template v-else-if="category === 'browsing'">
                                    <SettingsBrowsingPanel :settings="draft" @change="patchDraft" />
                                </template>

                                <template v-else-if="category === 'index'">
                                    <SettingsIndexPanel :settings="draft" @change="patchDraft" />
                                </template>

                                <template v-else-if="category === 'inference'">
                                    <div class="settings__wide">
                                        <InferenceEnginePanel
                                            :engine="inferenceEngine"
                                            :device="inferenceDevice"
                                            @update:engine="setInferenceEngine"
                                            @update:device="setInferenceDevice"
                                        />
                                    </div>
                                    <div class="settings__wide">
                                        <ModelManager :ready="props.ready" />
                                    </div>
                                </template>

                                <template v-else-if="category === 'network'">
                                    <SettingsNetworkPanel :settings="draft" @change="patchDraft" />
                                </template>

                                <template v-else-if="category === 'storage'">
                                    <SettingsStoragePanel
                                        :settings="draft"
                                        :data-dir="dataDir"
                                        @change="patchDraft"
                                    />
                                </template>

                                <template v-else-if="category === 'window'">
                                    <SettingsWindowPanel :settings="draft" @change="patchDraft" />
                                </template>

                                <template v-else-if="category === 'keybindings'">
                                    <SettingsKeybindingsPanel
                                        :keybindings="draft.keybindings"
                                        @change="
                                            (patch: Partial<Settings['keybindings']>) =>
                                                patchDraft({
                                                    keybindings: { ...draft.keybindings, ...patch },
                                                })
                                        "
                                    />
                                </template>

                                <template v-else-if="category === 'plugins'">
                                    <SettingsPluginsPanel
                                        :settings="draft"
                                        @change="patchDraft"
                                        @navigate="navigateFromPanel"
                                    />
                                </template>

                                <template v-else-if="activePluginPanel">
                                    <component
                                        :is="activePluginPanel.component"
                                        :ready="props.ready"
                                        @settings-sync="patchDraft"
                                    />
                                </template>

                                <template v-else-if="category === 'viewer'">
                                    <SettingsViewerPanel
                                        :settings="draft"
                                        @change="patchDraft"
                                        @navigate="navigateFromPanel"
                                    />
                                </template>

                                <template v-else-if="category === 'developer'">
                                    <SettingsDeveloperPanel
                                        :settings="draft"
                                        @change="patchDraft"
                                    />
                                    <div class="settings__wide">
                                        <SettingsDiagnosticsPanel
                                            :ready="props.ready"
                                            :settings="draft"
                                            @change="patchDraft"
                                        />
                                    </div>
                                </template>

                                <template v-else>
                                    <!-- 关于、更新与系统信息合并为一个分区：先看版本与设备，再看更新与许可。 -->
                                    <div class="settings__wide">
                                        <SystemPanel />
                                    </div>
                                    <div class="settings__wide">
                                        <UpdatePanel />
                                    </div>
                                    <SettingsAboutPanel :version="version" />
                                </template>
                            </div>
                        </Transition>
                    </div>
                </div>
            </div>
        </div>
    </section>
</template>

<style scoped>
/*
 * 设置页改为「全高度二级侧边栏 + 独立滚动正文」：
 * 左侧分类整页等高、自己滚动，正文在右侧自己的滚动容器里翻页；
 * 两栏之间只用一根发丝分隔，不再把导航包成卡片。
 */
/*
 * 用元素 + 类名提高特异性：页面根节点同时带 `.app-shell__page`（AppShell 的 flex column），
 * 只写 `.settings` 会与它打平，样式表顺序靠后的一方反而把方向改回纵向。
 */
section.settings {
    display: flex;
    flex-direction: row;
    flex: 1;
    min-width: 0;
    min-height: 0;
    overflow: hidden;
}

.settings__nav {
    flex: 0 0 320px;
    min-height: 0;
}

/* 导航右边缘的拖拽条：默认只露发丝线，悬停与拖拽时加粗为主题色。 */
.settings__resizer {
    position: relative;
    flex: 0 0 6px;
    cursor: col-resize;
    touch-action: none;
}

.settings__resizer::after {
    position: absolute;
    inset-block: 0;
    inset-inline-start: 50%;
    width: 1px;
    background: var(--px-material-hairline);
    content: '';
    transform: translateX(-50%);
    transition:
        width var(--px-motion-fast) var(--px-ease-standard),
        background var(--px-motion-fast) var(--px-ease-standard);
}

.settings__resizer:hover::after,
.settings__resizer:active::after {
    width: 2px;
    background: var(--px-color-brand);
}

.settings__pane {
    display: flex;
    flex: 1;
    min-width: 0;
    min-height: 0;
    flex-direction: column;
    overflow-y: auto;
    overscroll-behavior: contain;
    scrollbar-gutter: stable;
    padding: var(--px-page-gutter);
}

/* 正文整页收窄到一屏可读宽度，避免卡片被拉得过宽；导航已经占掉左侧一栏。 */
.settings__container {
    display: flex;
    width: 100%;
    max-width: 1080px;
    flex-direction: column;
    margin-inline: auto;
    gap: var(--px-page-gap);
}

.settings__body {
    display: block;
    width: 100%;
}

/* 分类导航的样式在 SettingsCategoryNav 里，与相册设置共用同一套外观。 */

.settings__content {
    display: flex;
    min-width: 0;
    flex-direction: column;
    gap: var(--px-section-body-gap);
}

/* 设置内容恒定单列：宽屏也不并列卡片，避免视线在左右两栏之间来回跳。
 * 卡片间距走 --px-section-gap，与相册设置共用同一组 Token。 */
.settings__grid {
    display: flex;
    flex-direction: column;
    gap: var(--px-section-gap);
}

/* 分区切换：先出后进，高度不同的两组卡片不会在过渡期间叠在一起。 */
.settings-swap-enter-active,
.settings-swap-leave-active {
    transition:
        opacity var(--px-motion-base) var(--px-ease-standard),
        transform var(--px-motion-base) var(--px-ease-standard);
}

.settings-swap-leave-active {
    transition-duration: var(--px-motion-fast), var(--px-motion-fast);
}

.settings-swap-enter-from {
    opacity: 0;
    transform: translate3d(0, 6px, 0);
}

.settings-swap-leave-to {
    opacity: 0;
    transform: translate3d(0, -4px, 0);
}

@media (prefers-reduced-motion: reduce) {
    .settings-swap-enter-active,
    .settings-swap-leave-active {
        transition: opacity var(--px-motion-fast) linear;
    }

    .settings-swap-enter-from,
    .settings-swap-leave-to {
        transform: none;
    }
}

.settings__wide {
    min-width: 0;
}

.settings__error {
    margin: 0;
    color: var(--px-color-danger-fg);
    font-size: var(--px-font-size-12);
}

/* 窄屏：设置主页是分区列表，进入分区后可返回；侧边栏不渲染。 */
@media (max-width: 839px) {
    section.settings {
        flex-direction: column;
    }

    .settings__pane {
        padding: var(--px-space-16);
    }
}

/* 返回键：无边框透明按钮，只用符号表示层级。 */
.settings__back {
    padding: 0 var(--px-space-4);
    border: 0;
    background: transparent;
}

.settings__back:hover {
    background: color-mix(in srgb, var(--px-color-text-1) 8%, transparent);
}

/* 分区列表：与设置卡片同一套语言——14 号字、52 行高、发丝分隔。 */
.settings__sections {
    display: flex;
    width: 100%;
    flex-direction: column;
    overflow: hidden;
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-20);
    background: var(--px-color-bg-1);
}

.settings__section {
    display: flex;
    width: 100%;
    min-height: 52px;
    align-items: center;
    gap: var(--px-space-12);
    padding: var(--px-space-8) var(--px-space-16);
    border: 0;
    border-block-end: 1px solid var(--px-color-border-subtle);
    background: transparent;
    color: var(--px-color-text-1);
    cursor: pointer;
    font-family: inherit;
    font-size: var(--px-font-size-14);
    text-align: start;
    transition: background var(--px-motion-fast) var(--px-ease-standard);
}

.settings__section:last-child {
    border-block-end: 0;
}

.settings__section:hover {
    background: color-mix(in srgb, var(--px-color-text-1) 5%, transparent);
}

.settings__section:focus-visible {
    outline: 2px solid var(--px-color-brand);
    outline-offset: -2px;
}

.settings__section-icon {
    flex: 0 0 auto;
    color: var(--px-color-text-2);
}

.settings__section-label {
    min-width: 0;
    flex: 1;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.settings__section-arrow {
    flex: 0 0 auto;
    color: var(--px-color-text-3);
}
</style>
