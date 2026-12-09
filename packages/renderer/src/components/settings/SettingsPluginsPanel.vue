<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import type { PluginInstallBody, PluginPreview, PluginSummary, Settings } from '@picturex/contracts'
import {
    PxButton,
    PxCheckbox,
    PxDialog,
    PxIcon,
    PxInput,
    PxPixivLogo,
    PxSwitch,
    PxTag,
} from '@xeonsky/app-ui'
import {
    installPlugin,
    listPlugins,
    previewPlugin,
    setPluginEnabled,
    uninstallPlugin,
} from '../../lib/engine'
import { hasMessage, t } from '../../lib/i18n'
import { describeIpcError } from '../../lib/ipc-error'
import PluginSettingsDialog from './PluginSettingsDialog.vue'
import SettingsSection from './SettingsSection.vue'

/**
 * 插件管理面板。
 *
 * 内置组件与外部插件分开呈现：前者提供随应用发布的功能开关和设置入口，
 * 后者列出安装来源、权限、依赖与运行状态，并提供安装、启停、配置与卸载。
 * 状态来自引擎插件管理器，外部插件的入口文件由 app:// 协议从数据目录提供。
 * 安装前先走预览路由读出 manifest，把来源、权限与缺失依赖交给用户确认后再落盘。
 */
const props = defineProps<{
    /** 当前设置草稿：内置组件的开关写回这里，由设置页统一自动保存。 */
    settings: Settings
}>()

/** 组件事件。 */
const emit = defineEmits<{
    /** 回传设置字段补丁。 */
    change: [patch: Partial<Settings>]
    /** 请求设置页跳转到指定分区。 */
    navigate: [category: string]
}>()

const items = ref<PluginSummary[]>([])
const loading = ref(false)
const busyId = ref<string | null>(null)
const error = ref<string | null>(null)
const npmOpen = ref(false)
const npmSpec = ref('')
const previewing = ref(false)
const installing = ref(false)
const pending = ref<{ body: PluginInstallBody; preview: PluginPreview } | null>(null)
/** 用户是否已勾选风险确认；每次预览都重新要求确认。 */
const riskAcknowledged = ref(false)
const removeTarget = ref<PluginSummary | null>(null)
const removing = ref(false)
const settingsTarget = ref<PluginSummary | null>(null)
const expandedErrors = ref<Record<string, boolean>>({})
let unsubscribe: (() => void) | null = null

/** 内置组件开关：Pixiv 集成。 */
const pixivEnabled = computed({
    get: () => props.settings.pixivEnabled,
    set: (value: boolean) => {
        emit('change', { pixivEnabled: value })
    },
})

/** 内置组件开关：独立查看器。 */
const standaloneViewerEnabled = computed({
    get: () => props.settings.standaloneViewerEnabled,
    set: (value: boolean) => {
        emit('change', { standaloneViewerEnabled: value })
    },
})

/** 状态文案键。 */
const statusKey: Record<PluginSummary['status'], string> = {
    active: 'settings.plugins.status.active',
    disabled: 'settings.plugins.status.disabled',
    failed: 'settings.plugins.status.failed',
    pending: 'settings.plugins.status.pending',
}

/** 来源文案键。 */
const sourceKey: Record<PluginSummary['source'], string> = {
    builtin: 'settings.plugins.source.builtin',
    directory: 'settings.plugins.source.directory',
    tarball: 'settings.plugins.source.tarball',
    npm: 'settings.plugins.source.npm',
}

/** 外部插件安装总开关。 */
const externalEnabled = computed({
    get: () => props.settings.externalPluginsEnabled,
    set: (value: boolean) => {
        emit('change', { externalPluginsEnabled: value })
    },
})

/** 外部插件：内置 Pixiv 由内置组件区单独呈现。 */
const externalPlugins = computed(() => items.value.filter((plugin) => plugin.source !== 'builtin'))

/** 是否显示外部插件空态。 */
const externalEmpty = computed(() => !loading.value && externalPlugins.value.length === 0)

/** 引擎上报的内置 Pixiv 清单项；列表尚未加载时为 null。 */
const builtinPixiv = computed(
    () =>
        items.value.find((plugin) => plugin.id === 'pixiv' && plugin.source === 'builtin') ?? null,
)

/** Pixiv 运行状态：优先使用引擎上报值，列表未就绪时按设置开关推断。 */
const pixivStatus = computed<PluginSummary['status']>(
    () => builtinPixiv.value?.status ?? (pixivEnabled.value ? 'pending' : 'disabled'),
)

/** 独立查看器没有引擎插件，状态直接跟随设置开关。 */
const viewerStatus = computed<PluginSummary['status']>(() =>
    standaloneViewerEnabled.value ? 'active' : 'disabled',
)

/** 预览里的权限分组。 */
const permissionGroups = computed(() => {
    const preview = pending.value?.preview
    if (!preview) {
        return []
    }
    return [
        {
            key: 'engine',
            label: t('settings.plugins.previewEngine'),
            items: preview.permissions.engine,
        },
        {
            key: 'renderer',
            label: t('settings.plugins.previewRenderer'),
            items: preview.permissions.renderer,
        },
    ].filter((group) => group.items.length > 0)
})

/** 预览里是否声明了任何权限。 */
const hasPermissions = computed(() => permissionGroups.value.length > 0)

/** 预览里是否声明了依赖。 */
const previewDependencies = computed(() => pending.value?.preview.dependsOn ?? [])

/** 预览里尚未安装或未启用的依赖。 */
const previewMissingDependencies = computed(() => pending.value?.preview.missingDependencies ?? [])

/** 已安装且已启用的插件标识集合，用于判断依赖是否就绪。 */
const readyPluginIds = computed(
    () => new Set(items.value.filter((plugin) => plugin.enabled).map((plugin) => plugin.id)),
)

/**
 * 取插件尚未就绪的依赖；未安装与已禁用都会让插件无法加载。
 *
 * @param plugin 插件清单项
 * @returns 未就绪的依赖标识
 */
function missingDependenciesOf(plugin: PluginSummary): string[] {
    return plugin.dependsOn.filter((dependency) => !readyPluginIds.value.has(dependency))
}

/**
 * 把权限字符串翻译成可读文案；未知权限原样展示，避免隐藏插件能力。
 *
 * @param permission 权限字符串
 * @returns 展示文案
 */
function permissionLabel(permission: string): string {
    if (permission === 'net:fetch:*') {
        return t('settings.plugins.permission.networkAll')
    }
    const netPrefix = 'net:fetch:'
    if (permission.startsWith(netPrefix)) {
        return t('settings.plugins.permission.network', {
            host: permission.slice(netPrefix.length),
        })
    }
    const key = `settings.plugins.permission.${permission}`
    return hasMessage(key) ? t(key) : permission
}

/**
 * 统计插件声明的权限数。
 *
 * @param plugin 插件清单项
 * @returns 权限总数
 */
function permissionCount(plugin: PluginSummary): number {
    return plugin.permissions.engine.length + plugin.permissions.renderer.length
}

/**
 * 拼接权限原文，用于悬停提示。
 *
 * @param plugin 插件清单项
 * @returns 以逗号分隔的权限字符串
 */
function permissionTitle(plugin: PluginSummary): string {
    return [...plugin.permissions.engine, ...plugin.permissions.renderer].join(', ')
}

/**
 * 打开内置组件的设置分区。
 *
 * 分区可见性跟随开关：先启用再跳转，避免点「设置」却落在被隐藏的分类上。
 *
 * @param category 目标设置分区
 * @returns 无
 */
function openBuiltinSettings(category: 'pixiv' | 'viewer'): void {
    if (category === 'pixiv' && !props.settings.pixivEnabled) {
        emit('change', { pixivEnabled: true })
    }
    if (category === 'viewer' && !props.settings.standaloneViewerEnabled) {
        emit('change', { standaloneViewerEnabled: true })
    }
    emit('navigate', category)
}

/**
 * 重新读取插件列表。
 *
 * @returns 无
 */
async function refresh(): Promise<void> {
    loading.value = true
    error.value = null
    try {
        items.value = (await listPlugins()).items
    } catch (caught) {
        error.value = describeIpcError(caught, t('common.error'))
    } finally {
        loading.value = false
    }
}

/**
 * 切换插件启用状态。
 *
 * @param plugin 插件
 * @param enabled 目标状态
 * @returns 无
 */
async function toggle(plugin: PluginSummary, enabled: boolean): Promise<void> {
    if (busyId.value) {
        return
    }
    busyId.value = plugin.id
    error.value = null
    try {
        const updated = await setPluginEnabled(plugin.id, enabled)
        items.value = items.value.map((item) => (item.id === updated.id ? updated : item))
    } catch (caught) {
        error.value = describeIpcError(caught, t('common.error'))
    } finally {
        busyId.value = null
    }
}

/**
 * 重新装载加载失败的插件；再次启用会重新执行装载流程。
 *
 * @param plugin 插件
 * @returns 无
 */
async function retry(plugin: PluginSummary): Promise<void> {
    await toggle(plugin, true)
}

/**
 * 展开或收起插件错误详情。
 *
 * @param pluginId 插件标识
 * @returns 无
 */
function toggleError(pluginId: string): void {
    expandedErrors.value = {
        ...expandedErrors.value,
        [pluginId]: !expandedErrors.value[pluginId],
    }
}

/**
 * 从目录安装插件。
 *
 * @returns 无
 */
async function installFromDirectory(): Promise<void> {
    const path = await window.picturex.app.pickDirectory()
    if (!path) {
        return
    }
    await openPreview({ source: 'directory', path })
}

/**
 * 从压缩包安装插件。
 *
 * @returns 无
 */
async function installFromTarball(): Promise<void> {
    const path = await window.picturex.app.pickFile({
        title: t('settings.plugins.installTarball'),
        extensions: ['tgz'],
    })
    if (!path) {
        return
    }
    await openPreview({ source: 'tarball', path })
}

/**
 * 从 npm 安装插件。
 *
 * @returns 无
 */
async function installFromNpm(): Promise<void> {
    const spec = npmSpec.value.trim()
    if (!spec) {
        return
    }
    npmOpen.value = false
    await openPreview({ source: 'npm', spec })
}

/**
 * 读取安装预览并打开确认对话框。
 *
 * @param body 安装请求
 * @returns 无
 */
async function openPreview(body: PluginInstallBody): Promise<void> {
    if (previewing.value || installing.value) {
        return
    }
    previewing.value = true
    error.value = null
    try {
        const preview = await previewPlugin(body)
        riskAcknowledged.value = false
        pending.value = { body, preview }
    } catch (caught) {
        error.value = describeIpcError(caught, t('settings.plugins.previewFailed'))
    } finally {
        previewing.value = false
    }
}

/**
 * 确认安装并刷新列表。
 *
 * @returns 无
 */
async function confirmInstall(): Promise<void> {
    const target = pending.value
    if (!target || installing.value || target.preview.builtinConflict) {
        return
    }
    if (!riskAcknowledged.value) {
        return
    }
    installing.value = true
    error.value = null
    try {
        await installPlugin({ ...target.body, acknowledgeRisk: true })
        pending.value = null
        if (target.body.spec) {
            npmSpec.value = ''
        }
        await refresh()
    } catch (caught) {
        error.value = describeIpcError(caught, t('common.error'))
    } finally {
        installing.value = false
    }
}

/**
 * 卸载插件。
 *
 * @returns 无
 */
async function confirmRemove(): Promise<void> {
    const target = removeTarget.value
    if (!target || removing.value) {
        return
    }
    removing.value = true
    error.value = null
    try {
        await uninstallPlugin(target.id)
        removeTarget.value = null
        await refresh()
    } catch (caught) {
        error.value = describeIpcError(caught, t('common.error'))
    } finally {
        removing.value = false
    }
}

onMounted(() => {
    void refresh()
    const bridge = window.picturex
    if (bridge) {
        unsubscribe = bridge.engine.onEvent((event) => {
            if (event.type === 'plugins.changed') {
                void refresh()
            }
        })
    }
})

onBeforeUnmount(() => {
    unsubscribe?.()
    unsubscribe = null
})
</script>

<template>
    <div class="plugins">
        <SettingsSection :title="t('settings.plugins.builtin.title')" wide>
            <div class="plugins__builtin-list">
                <article class="builtin">
                    <span class="builtin__icon">
                        <PxPixivLogo :size="20" />
                    </span>
                    <div class="builtin__main">
                        <div class="builtin__heading">
                            <span class="builtin__name">
                                {{ t('settings.plugins.builtin.pixiv') }}
                            </span>
                            <span
                                class="plugins__status"
                                :class="[`plugins__status--${pixivStatus}`]"
                            >
                                {{ t(statusKey[pixivStatus]) }}
                            </span>
                        </div>
                        <p class="builtin__hint">
                            {{ t('settings.plugins.builtin.pixivHint') }}
                        </p>
                    </div>
                    <div class="builtin__actions">
                        <PxSwitch
                            v-model="pixivEnabled"
                            :aria-label="t('settings.plugins.builtin.pixiv')"
                        />
                        <PxButton size="small" type="text" @click="openBuiltinSettings('pixiv')">
                            {{ t('settings.plugins.settings') }}
                        </PxButton>
                    </div>
                </article>

                <article class="builtin">
                    <span class="builtin__icon">
                        <PxIcon name="viewer" :size="20" />
                    </span>
                    <div class="builtin__main">
                        <div class="builtin__heading">
                            <span class="builtin__name">
                                {{ t('settings.plugins.builtin.viewer') }}
                            </span>
                            <span
                                class="plugins__status"
                                :class="[`plugins__status--${viewerStatus}`]"
                            >
                                {{
                                    t(
                                        standaloneViewerEnabled
                                            ? 'settings.plugins.status.enabled'
                                            : 'settings.plugins.status.disabled',
                                    )
                                }}
                            </span>
                        </div>
                        <p class="builtin__hint">
                            {{ t('settings.plugins.builtin.viewerHint') }}
                        </p>
                    </div>
                    <div class="builtin__actions">
                        <PxSwitch
                            v-model="standaloneViewerEnabled"
                            :aria-label="t('settings.plugins.builtin.viewer')"
                        />
                        <PxButton size="small" type="text" @click="openBuiltinSettings('viewer')">
                            {{ t('settings.plugins.settings') }}
                        </PxButton>
                    </div>
                </article>
            </div>
        </SettingsSection>

        <SettingsSection :title="t('settings.plugins.external.title')" wide>
            <div class="plugins__gate">
                <div class="plugins__gate-text">
                    <span class="plugins__gate-title">
                        {{ t('settings.plugins.external.gate') }}
                    </span>
                    <span class="plugins__hint">
                        {{ t('settings.plugins.external.gateHint') }}
                    </span>
                </div>
                <PxSwitch
                    :model-value="externalEnabled"
                    :aria-label="t('settings.plugins.external.gate')"
                    @update:model-value="externalEnabled = $event"
                />
            </div>

            <template v-if="!externalEmpty" #actions>
                <PxButton
                    size="small"
                    :disabled="previewing || installing || !externalEnabled"
                    @click="installFromDirectory"
                >
                    {{ t('settings.plugins.installDirectory') }}
                </PxButton>
                <PxButton
                    size="small"
                    :disabled="previewing || installing || !externalEnabled"
                    @click="installFromTarball"
                >
                    {{ t('settings.plugins.installTarball') }}
                </PxButton>
                <PxButton
                    size="small"
                    :disabled="previewing || installing || !externalEnabled"
                    @click="npmOpen = true"
                >
                    {{ t('settings.plugins.installNpm') }}
                </PxButton>
            </template>

            <p v-if="error" class="plugins__error" role="alert">{{ error }}</p>
            <p v-if="loading" class="plugins__hint" role="status">{{ t('common.loading') }}</p>

            <div v-else-if="externalEmpty" class="plugins__empty">
                <p class="plugins__empty-title">{{ t('settings.plugins.empty') }}</p>
                <p class="plugins__hint">{{ t('settings.plugins.emptyHint') }}</p>
                <p v-if="!externalEnabled" class="plugins__hint">
                    {{ t('settings.plugins.external.gateOff') }}
                </p>
                <div v-else class="plugins__empty-actions">
                    <PxButton
                        size="small"
                        :disabled="previewing || installing"
                        @click="installFromDirectory"
                    >
                        {{ t('settings.plugins.installDirectory') }}
                    </PxButton>
                    <PxButton
                        size="small"
                        :disabled="previewing || installing"
                        @click="installFromTarball"
                    >
                        {{ t('settings.plugins.installTarball') }}
                    </PxButton>
                    <PxButton
                        size="small"
                        :disabled="previewing || installing"
                        @click="npmOpen = true"
                    >
                        {{ t('settings.plugins.installNpm') }}
                    </PxButton>
                </div>
            </div>

            <div v-else class="plugins__list">
                <article
                    v-for="plugin in externalPlugins"
                    :key="plugin.id"
                    class="plugin"
                    :class="{ 'plugin--failed': plugin.status === 'failed' }"
                >
                    <header class="plugin__head">
                        <div class="plugin__title">
                            <PxIcon class="plugin__icon" name="extension" :size="16" />
                            <span class="plugin__name">{{ plugin.name }}</span>
                            <span
                                class="plugins__status"
                                :class="[`plugins__status--${plugin.status}`]"
                                :title="plugin.error ?? undefined"
                            >
                                {{ t(statusKey[plugin.status]) }}
                            </span>
                        </div>
                        <div class="plugin__actions">
                            <PxSwitch
                                :model-value="plugin.enabled"
                                :disabled="!plugin.toggleable || busyId === plugin.id"
                                :aria-label="plugin.name"
                                @update:model-value="toggle(plugin, $event)"
                            />
                            <PxButton
                                v-if="plugin.hasSettings"
                                size="small"
                                type="text"
                                :disabled="busyId === plugin.id || removing"
                                @click="settingsTarget = plugin"
                            >
                                {{ t('settings.plugins.settings') }}
                            </PxButton>
                            <PxButton
                                size="small"
                                type="text"
                                danger
                                :disabled="busyId === plugin.id || removing"
                                @click="removeTarget = plugin"
                            >
                                {{ t('settings.plugins.uninstall') }}
                            </PxButton>
                        </div>
                    </header>

                    <p class="plugin__description">
                        {{ plugin.description ?? plugin.id }}
                    </p>

                    <div class="plugin__meta">
                        <span>{{
                            t('settings.plugins.version', { version: plugin.version })
                        }}</span>
                        <span>{{ t(sourceKey[plugin.source]) }}</span>
                        <span v-if="permissionCount(plugin) > 0" :title="permissionTitle(plugin)">
                            {{
                                t('settings.plugins.permissionsSummary', {
                                    count: permissionCount(plugin),
                                })
                            }}
                        </span>
                        <span>{{
                            t('settings.plugins.apiVersion', { version: plugin.apiVersion })
                        }}</span>
                    </div>

                    <div v-if="plugin.dependsOn.length > 0" class="plugin__dependencies">
                        <span class="plugins__meta-label">
                            {{ t('settings.plugins.dependencies') }}
                        </span>
                        <PxTag
                            v-for="dependency in plugin.dependsOn"
                            :key="dependency"
                            :class="{
                                'plugin__dependency--missing':
                                    missingDependenciesOf(plugin).includes(dependency),
                            }"
                            :title="
                                missingDependenciesOf(plugin).includes(dependency)
                                    ? t('settings.plugins.dependencyMissing')
                                    : undefined
                            "
                        >
                            {{ dependency }}
                        </PxTag>
                    </div>

                    <p v-if="missingDependenciesOf(plugin).length > 0" class="plugin__missing">
                        {{
                            t('settings.plugins.missingDependencies', {
                                dependencies: missingDependenciesOf(plugin).join(', '),
                            })
                        }}
                        <span class="plugins__hint">
                            {{ t('settings.plugins.missingDependenciesHint') }}
                        </span>
                    </p>

                    <div v-if="plugin.error" class="plugin__error">
                        <p v-if="expandedErrors[plugin.id]" class="plugin__error-text">
                            {{ plugin.error }}
                        </p>
                        <div class="plugin__error-actions">
                            <PxButton size="small" type="text" @click="toggleError(plugin.id)">
                                {{
                                    t(
                                        expandedErrors[plugin.id]
                                            ? 'settings.plugins.hideError'
                                            : 'settings.plugins.showError',
                                    )
                                }}
                            </PxButton>
                            <PxButton
                                size="small"
                                type="text"
                                :disabled="busyId === plugin.id"
                                @click="retry(plugin)"
                            >
                                {{ t('settings.plugins.retry') }}
                            </PxButton>
                        </div>
                    </div>
                </article>
            </div>
        </SettingsSection>

        <PxDialog
            :open="npmOpen"
            :title="t('settings.plugins.installNpm')"
            :ok-text="t('settings.plugins.preview')"
            :cancel-text="t('common.cancel')"
            :confirm-loading="previewing"
            @confirm="installFromNpm"
            @cancel="npmOpen = false"
        >
            <div class="plugins__npm">
                <p class="plugins__hint">{{ t('settings.plugins.npmHint') }}</p>
                <PxInput
                    v-model="npmSpec"
                    :placeholder="t('settings.plugins.npmPlaceholder')"
                    :disabled="previewing"
                />
            </div>
        </PxDialog>

        <PxDialog
            :open="pending !== null"
            :title="t('settings.plugins.previewTitle')"
            :ok-text="t('settings.plugins.install')"
            :cancel-text="t('common.cancel')"
            :confirm-loading="installing"
            :ok-disabled="!riskAcknowledged"
            @confirm="confirmInstall"
            @cancel="pending = null"
        >
            <div v-if="pending" class="plugins__preview">
                <p class="plugins__preview-title">
                    <span class="plugins__preview-name">{{ pending.preview.name }}</span>
                    <span class="plugins__meta">
                        {{ t('settings.plugins.version', { version: pending.preview.version }) }}
                        · {{ t(sourceKey[pending.preview.source]) }} ·
                        {{
                            t('settings.plugins.apiVersion', {
                                version: pending.preview.apiVersion,
                            })
                        }}
                    </span>
                </p>
                <p class="plugins__hint">
                    {{ pending.preview.description ?? pending.preview.id }}
                </p>
                <p class="plugins__risk">{{ t('settings.plugins.previewRisk') }}</p>
                <label class="plugins__risk-confirm">
                    <PxCheckbox v-model="riskAcknowledged" />
                    <span>{{ t('settings.plugins.previewRiskConfirm') }}</span>
                </label>
                <p v-if="pending.preview.builtinConflict" class="plugins__error">
                    {{ t('settings.plugins.previewBuiltinConflict') }}
                </p>
                <p v-else-if="pending.preview.replaces" class="plugins__hint">
                    {{
                        t('settings.plugins.previewReplaces', {
                            version: pending.preview.installedVersion ?? '',
                        })
                    }}
                </p>

                <div v-if="previewDependencies.length > 0" class="plugins__dependencies">
                    <p class="plugins__scope-label">
                        {{ t('settings.plugins.dependencies') }}
                    </p>
                    <div class="plugins__chips">
                        <PxTag
                            v-for="dependency in previewDependencies"
                            :key="dependency"
                            :class="{
                                'plugins__chip--missing':
                                    previewMissingDependencies.includes(dependency),
                            }"
                        >
                            {{ dependency }}
                        </PxTag>
                    </div>
                    <p v-if="previewMissingDependencies.length > 0" class="plugins__error">
                        {{
                            t('settings.plugins.previewMissingDependencies', {
                                dependencies: previewMissingDependencies.join(', '),
                            })
                        }}
                    </p>
                    <p v-if="previewMissingDependencies.length > 0" class="plugins__hint">
                        {{ t('settings.plugins.previewMissingHint') }}
                    </p>
                </div>

                <div v-if="hasPermissions" class="plugins__permissions">
                    <div v-for="group in permissionGroups" :key="group.key" class="plugins__scope">
                        <p class="plugins__scope-label">{{ group.label }}</p>
                        <ul class="plugins__permission-list">
                            <li v-for="permission in group.items" :key="permission">
                                {{ permissionLabel(permission) }}
                            </li>
                        </ul>
                    </div>
                </div>
                <p v-else class="plugins__hint">{{ t('settings.plugins.previewNoPermissions') }}</p>
            </div>
        </PxDialog>

        <PxDialog
            :open="removeTarget !== null"
            :title="t('settings.plugins.uninstallTitle')"
            :ok-text="t('settings.plugins.uninstall')"
            :cancel-text="t('common.cancel')"
            :confirm-loading="removing"
            @confirm="confirmRemove"
            @cancel="removeTarget = null"
        >
            <p class="plugins__hint">
                {{ t('settings.plugins.uninstallHint', { name: removeTarget?.name ?? '' }) }}
            </p>
        </PxDialog>

        <PluginSettingsDialog
            :open="settingsTarget !== null"
            :plugin="settingsTarget"
            @close="settingsTarget = null"
        />
    </div>
</template>

<style scoped>
.plugins {
    display: flex;
    min-width: 0;
    flex-direction: column;
    gap: var(--px-section-gap);
}

/* 内置组件按「图标 + 名称说明 + 控件」排成一行，行间只用一枚发丝分隔。 */
.plugins__builtin-list {
    display: flex;
    flex-direction: column;
}

.builtin {
    display: flex;
    align-items: flex-start;
    gap: var(--px-space-12);
    padding-block: var(--px-section-row-gap);
    border-block-end: 1px solid var(--px-color-border-subtle);
}

.builtin:first-child {
    padding-block-start: 0;
}

.builtin:last-child {
    padding-block-end: 0;
    border-block-end: 0;
}

.builtin__icon {
    display: grid;
    width: 36px;
    height: 36px;
    flex: 0 0 auto;
    place-items: center;
    border-radius: var(--px-radius-10);
    background: color-mix(in srgb, var(--px-color-brand) 10%, transparent);
    color: var(--px-color-text-2);
}

.builtin__main {
    display: flex;
    min-width: 0;
    flex: 1;
    flex-direction: column;
    gap: var(--px-space-4);
}

.builtin__heading {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--px-space-8);
}

.builtin__name {
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-14);
    font-weight: var(--px-font-weight-medium);
    line-height: var(--px-line-height-normal);
}

.builtin__hint {
    margin: 0;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-normal);
}

.builtin__actions {
    display: flex;
    flex: 0 0 auto;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--px-space-8);
}

.plugins__list {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-12);
}

/* 外部插件卡片：信息分三层——标题与操作、说明、元数据与依赖。 */
.plugin {
    display: flex;
    min-width: 0;
    flex-direction: column;
    gap: var(--px-space-8);
    padding: var(--px-space-12) var(--px-space-16);
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-12);
    background: var(--px-color-bg-2);
}

.plugin--failed {
    border-color: color-mix(in srgb, var(--px-color-danger) 36%, transparent);
}

.plugin__head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--px-space-8) var(--px-space-12);
}

.plugin__title {
    display: flex;
    min-width: 0;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--px-space-8);
}

.plugin__icon {
    flex: 0 0 auto;
    color: var(--px-color-text-3);
}

.plugin__name {
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-14);
    font-weight: var(--px-font-weight-medium);
}

.plugin__actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--px-space-8);
}

.plugin__description {
    margin: 0;
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-normal);
}

.plugin__meta {
    display: flex;
    flex-wrap: wrap;
    gap: var(--px-space-4) var(--px-space-12);
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
}

.plugin__dependencies {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--px-space-4) var(--px-space-8);
}

.plugins__meta-label {
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
}

.plugins__chips {
    display: flex;
    flex-wrap: wrap;
    gap: var(--px-space-4);
}

.plugin__dependency--missing,
.plugins__chip--missing {
    border-color: color-mix(in srgb, var(--px-color-danger) 40%, transparent);
    color: var(--px-color-danger-fg);
}

.plugin__missing {
    margin: 0;
    color: var(--px-color-danger-fg);
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-normal);
}

.plugin__error {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-4);
    padding: var(--px-space-8) var(--px-space-12);
    border: 1px solid color-mix(in srgb, var(--px-color-danger) 24%, transparent);
    border-radius: var(--px-radius-8);
    background: color-mix(in srgb, var(--px-color-danger) 6%, transparent);
}

.plugin__error-text {
    margin: 0;
    color: var(--px-color-danger-fg);
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-normal);
    overflow-wrap: anywhere;
}

.plugin__error-actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--px-space-4);
}

.plugins__empty {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: var(--px-space-8);
    padding: var(--px-space-16);
    border: 1px dashed var(--px-color-border);
    border-radius: var(--px-radius-12);
    background: color-mix(in srgb, var(--px-color-text-1) 2%, transparent);
}

.plugins__empty-title {
    margin: 0;
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-14);
    font-weight: var(--px-font-weight-medium);
}

.plugins__empty-actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--px-space-8);
}

.plugins__status {
    font-size: var(--px-font-size-12);
}

.plugins__status--active {
    color: var(--px-color-success-fg);
}

.plugins__status--failed {
    color: var(--px-color-danger-fg);
}

.plugins__status--disabled,
.plugins__status--pending {
    color: var(--px-color-text-3);
}

.plugins__hint {
    margin: 0;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: 1.6;
}

.plugins__error {
    margin: 0;
    color: var(--px-color-danger-fg);
    font-size: var(--px-font-size-12);
}

.plugins__risk {
    margin: 0;
    padding: var(--px-space-8) var(--px-space-12);
    border: 1px solid var(--px-color-border);
    border-radius: var(--px-radius-8);
    color: var(--px-color-warning-fg);
    font-size: var(--px-font-size-12);
    line-height: 1.6;
}

.plugins__gate {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--px-space-12);
    padding: var(--px-space-8) var(--px-space-12);
    border: 1px solid var(--px-color-border);
    border-radius: var(--px-radius-8);
}

.plugins__gate-text {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-4);
}

.plugins__gate-title {
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-12);
    font-weight: var(--px-font-weight-medium);
}

.plugins__risk-confirm {
    display: flex;
    align-items: flex-start;
    gap: var(--px-space-8);
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    line-height: 1.6;
    cursor: pointer;
}

.plugins__npm {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-12);
}

.plugins__preview {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-12);
}

.plugins__preview-title {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: var(--px-space-8);
    margin: 0;
}

.plugins__preview-name {
    font-weight: 600;
}

.plugins__dependencies {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-8);
    padding: var(--px-space-12);
    border: 1px solid var(--px-color-border);
    border-radius: var(--px-radius-8);
}

.plugins__permissions {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-8);
    padding: var(--px-space-12);
    border: 1px solid var(--px-color-border);
    border-radius: var(--px-radius-8);
}

.plugins__scope-label {
    margin: 0 0 var(--px-space-4);
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
}

.plugins__permission-list {
    margin: 0;
    padding-left: var(--px-space-16);
    font-size: var(--px-font-size-14);
    line-height: 1.7;
}
</style>
