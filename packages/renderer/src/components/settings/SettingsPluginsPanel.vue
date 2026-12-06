<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import type { PluginInstallBody, PluginPreview, PluginSummary } from '@picturex/contracts'
import { PxButton, PxDialog, PxInput, PxSwitch } from '@picturex/ui'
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
import SettingsRow from './SettingsRow.vue'
import SettingsSection from './SettingsSection.vue'

/**
 * 插件管理面板。
 *
 * 列出内置与外部插件，提供安装、启停与卸载；状态来自引擎插件管理器，
 * 外部插件的入口文件由 app:// 协议从数据目录提供。
 * 安装前先走预览路由读出 manifest，把来源与权限交给用户确认后再落盘。
 */
const items = ref<PluginSummary[]>([])
const loading = ref(false)
const busyId = ref<string | null>(null)
const error = ref<string | null>(null)
const npmOpen = ref(false)
const npmSpec = ref('')
const previewing = ref(false)
const installing = ref(false)
const pending = ref<{ body: PluginInstallBody; preview: PluginPreview } | null>(null)
const removeTarget = ref<PluginSummary | null>(null)
const removing = ref(false)
const settingsTarget = ref<PluginSummary | null>(null)
let unsubscribe: (() => void) | null = null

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

/** 是否显示空态。 */
const empty = computed(() => !loading.value && items.value.length === 0)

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
 * @returns 以顿号分隔的权限字符串
 */
function permissionTitle(plugin: PluginSummary): string {
    return [...plugin.permissions.engine, ...plugin.permissions.renderer].join('、')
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
    installing.value = true
    error.value = null
    try {
        await installPlugin(target.body)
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
    <SettingsSection :title="t('settings.plugins.title')" :hint="t('settings.plugins.hint')" wide>
        <template #actions>
            <PxButton
                size="small"
                :disabled="previewing || installing"
                @click="installFromDirectory"
            >
                {{ t('settings.plugins.installDirectory') }}
            </PxButton>
            <PxButton size="small" :disabled="previewing || installing" @click="installFromTarball">
                {{ t('settings.plugins.installTarball') }}
            </PxButton>
            <PxButton size="small" :disabled="previewing || installing" @click="npmOpen = true">
                {{ t('settings.plugins.installNpm') }}
            </PxButton>
        </template>

        <p v-if="error" class="plugins__error" role="alert">{{ error }}</p>
        <p v-if="loading" class="plugins__hint" role="status">{{ t('common.loading') }}</p>
        <p v-else-if="empty" class="plugins__hint">{{ t('settings.plugins.empty') }}</p>

        <SettingsRow
            v-for="plugin in items"
            :key="plugin.id"
            :label="plugin.name"
            :hint="plugin.description ?? plugin.id"
        >
            <div class="plugins__item">
                <span class="plugins__meta">
                    {{ t('settings.plugins.version', { version: plugin.version }) }}
                    · {{ t(sourceKey[plugin.source]) }}
                </span>
                <span
                    v-if="permissionCount(plugin) > 0"
                    class="plugins__permission-count"
                    :title="permissionTitle(plugin)"
                >
                    {{
                        t('settings.plugins.permissionsSummary', { count: permissionCount(plugin) })
                    }}
                </span>
                <span
                    class="plugins__status"
                    :class="[`plugins__status--${plugin.status}`]"
                    :title="plugin.error ?? undefined"
                >
                    {{ t(statusKey[plugin.status]) }}
                </span>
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
                    v-if="plugin.source !== 'builtin'"
                    size="small"
                    type="text"
                    danger
                    :disabled="busyId === plugin.id || removing"
                    @click="removeTarget = plugin"
                >
                    {{ t('settings.plugins.uninstall') }}
                </PxButton>
            </div>
        </SettingsRow>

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
    </SettingsSection>
</template>

<style scoped>
.plugins__item {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--px-space-8);
}

.plugins__meta {
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
}

.plugins__permission-count {
    padding: 0 var(--px-space-8);
    border: 1px solid var(--px-color-border);
    border-radius: var(--px-radius-full);
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: 1.6;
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
