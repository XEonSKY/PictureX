<script setup lang="ts">
import { computed } from 'vue'
import type { Settings } from '../../contracts'
import PxCheckbox from '../../design-system/components/PxCheckbox.vue'
import PxSelect from '../../design-system/components/PxSelect.vue'
import { t } from '../../util/i18n'
import SettingsRow from './SettingsRow.vue'
import SettingsSection from './SettingsSection.vue'
import SettingsTextField from './SettingsTextField.vue'

/** 组件属性：网络分区的设置草稿。 */
const props = defineProps<{
    /** 当前设置草稿。 */
    settings: Settings
}>()

/** 组件事件：向父页面回传设置字段补丁。 */
const emit = defineEmits<{
    /** 回传设置字段补丁。 */
    change: [patch: Partial<Settings>]
}>()

/** 代理模式下拉选项。 */
const proxyModeOptions = computed(() => [
    { label: t('settings.network.proxy.system'), value: 'system' },
    { label: t('settings.network.proxy.global'), value: 'global' },
    { label: t('settings.network.proxy.none'), value: 'none' },
])

/** 代理范围下拉选项。 */
const proxyScopeOptions = computed(() => [
    { label: t('settings.network.scope.all'), value: 'all' },
    { label: t('settings.network.scope.modules'), value: 'modules' },
])

/** 代理协议下拉选项：协议名为专有名词，不翻译。 */
const proxyProtocolOptions = [
    { label: 'HTTP', value: 'http' },
    { label: 'HTTPS', value: 'https' },
    { label: 'SOCKS5', value: 'socks5' },
]

/** 代理协议双向绑定。 */
const proxyProtocol = computed<'http' | 'https' | 'socks5'>({
    get: () => props.settings.proxyProtocol,
    set: (value) => {
        emit('change', { proxyProtocol: value })
    },
})

/** 代理地址双向绑定。 */
const proxyHost = computed({
    get: () => props.settings.proxyHost,
    set: (value: string) => {
        emit('change', { proxyHost: value })
    },
})

/** 代理端口双向绑定：输入按十进制解析，越界或非数字不提交。 */
const proxyPort = computed({
    get: () => String(props.settings.proxyPort),
    set: (value: string) => {
        const port = Number.parseInt(value, 10)
        if (Number.isFinite(port) && port >= 1 && port <= 65535) {
            emit('change', { proxyPort: port })
        }
    },
})

/** 代理地址三段控件的禁用原因：只有全局代理才需要填协议/地址/端口。 */
const proxyAddressDisabledReason = computed<string>(() => {
    if (props.settings.proxyMode === 'none') {
        return t('settings.locked.proxyNone')
    }
    return props.settings.proxyMode === 'global' ? '' : t('settings.locked.proxyNotGlobal')
})

/** Pixiv 是否选择了直连 / 增强连接（此时由联动规则关闭它的模块开关）。 */
const pixivDirect = computed<boolean>(() => props.settings.pixivConnection !== 'proxy')

/** 代理范围的实际生效值：Pixiv 直连时固定为按模块。 */
const effectiveScope = computed<Settings['proxyScope']>(() =>
    pixivDirect.value ? 'modules' : props.settings.proxyScope,
)

/** 代理范围的禁用原因。 */
const proxyScopeDisabledReason = computed<string>(() => {
    if (props.settings.proxyMode === 'none') {
        return t('settings.locked.proxyNone')
    }
    return pixivDirect.value ? t('settings.locked.pixivDirectScope') : ''
})

/**
 * 单个模块开关的禁用原因。
 *
 * @param key 模块标识
 * @returns 禁用原因；为空串表示可用
 */
function moduleDisabledReasonOf(key: keyof Settings['proxyModules']): string {
    if (props.settings.proxyMode === 'none') {
        return t('settings.locked.proxyNone')
    }
    if (key === 'pixiv') {
        // Pixiv 模块由 Pixiv 连接方式单点决定，不允许在此单独切换，避免「改了不生效」。
        return pixivDirect.value
            ? t('settings.locked.pixivDirect')
            : t('settings.locked.pixivLinkedOn')
    }
    if (effectiveScope.value === 'modules') {
        return ''
    }
    return t('settings.locked.proxyScopeAll')
}

/** Pixiv 模块开关的实际生效值：走代理恒为开，直连恒为关。 */
const pixivModuleValue = computed<boolean>(() => !pixivDirect.value)

/**
 * 应用代理模式选择。
 *
 * @param value 下拉框原始值
 * @returns 无
 */
function onProxyModeChange(value: string): void {
    if (value === 'system' || value === 'global' || value === 'none') {
        emit('change', { proxyMode: value })
    }
}

/**
 * 应用代理范围选择。
 *
 * @param value 下拉框原始值
 * @returns 无
 */
function onProxyScopeChange(value: string): void {
    if (value === 'all' || value === 'modules') {
        emit('change', { proxyScope: value })
    }
}

/**
 * 切换单个模块的代理开关。
 *
 * @param module 模块标识
 * @param value 开关值
 * @returns 无
 */
function setProxyModule(module: keyof Settings['proxyModules'], value: boolean): void {
    const proxyModules = { ...props.settings.proxyModules }
    proxyModules[module] = value
    emit('change', { proxyModules })
}

/** 模块代理条目：标签文案与标识。 */
const proxyModuleRows = computed<{ key: keyof Settings['proxyModules']; label: string }[]>(() => [
    { key: 'pixiv', label: t('settings.network.module.pixiv') },
    { key: 'updates', label: t('settings.network.module.updates') },
])
</script>

<template>
    <SettingsSection :title="t('settings.card.proxy')">
        <SettingsRow :label="t('settings.network.proxy')">
            <PxSelect
                :model-value="settings.proxyMode"
                :options="proxyModeOptions"
                :max-width="200"
                @update:model-value="onProxyModeChange"
            />
        </SettingsRow>
        <SettingsRow
            :label="t('settings.network.proxyAddress')"
            :disabled-reason="proxyAddressDisabledReason"
            control="grow"
        >
            <PxSelect
                v-model="proxyProtocol"
                :options="proxyProtocolOptions"
                :max-width="120"
                :disabled="settings.proxyMode !== 'global'"
            />
            <SettingsTextField
                v-model="proxyHost"
                :disabled="settings.proxyMode !== 'global'"
                placeholder="127.0.0.1"
                :max-width="220"
            />
            <SettingsTextField
                v-model="proxyPort"
                :disabled="settings.proxyMode !== 'global'"
                placeholder="10808"
                :max-width="120"
            />
        </SettingsRow>
        <SettingsRow
            :label="t('settings.network.scope')"
            :disabled-reason="proxyScopeDisabledReason"
        >
            <PxSelect
                :model-value="effectiveScope"
                :options="proxyScopeOptions"
                :max-width="200"
                :disabled="proxyScopeDisabledReason !== ''"
                @update:model-value="onProxyScopeChange"
            />
        </SettingsRow>
        <SettingsRow v-for="row in proxyModuleRows" :key="row.key" :label="row.label">
            <PxCheckbox
                :model-value="
                    row.key === 'pixiv' ? pixivModuleValue : settings.proxyModules[row.key]
                "
                :disabled="moduleDisabledReasonOf(row.key) !== ''"
                :aria-label="row.label"
                @update:model-value="setProxyModule(row.key, $event)"
            />
        </SettingsRow>
    </SettingsSection>
</template>

<style scoped>
/* Pixiv 与代理的联动说明：常驻一行，避免「改了没生效」的疑问。 */
.network__link {
    margin: var(--px-space-8) 0 0;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-normal);
}

.network__link--warn {
    color: var(--px-color-danger-fg);
}
</style>
