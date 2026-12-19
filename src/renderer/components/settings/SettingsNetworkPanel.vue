<script setup lang="ts">
import { computed, ref } from 'vue'
import type { Settings } from '../../contracts'
import { PxCheckbox, PxIcon, PxIconButton, PxSelect } from '../../design-system'
import { createRequest, requestData } from '../../util/api/core'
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

/** HuggingFace 下载源下拉选项：只有官方与镜像两档。 */
const mirrorOptions = computed(() => [
    { label: t('settings.network.mirror.mirror'), value: 'mirror' },
    { label: t('settings.network.mirror.official'), value: 'official' },
])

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

/** 两个下载源的探测结果与当前生效地址。 */
interface SourceTestResult {
    /** 官方源 */
    official: { reachable: boolean; latencyMs: number; reason: string }
    /** 镜像源 */
    mirror: { reachable: boolean; latencyMs: number; reason: string }
    /** 当前设置实际使用的基地址 */
    current: string
}

/** 正在探测下载源。 */
const sourceTesting = ref<boolean>(false)
/** 最近一次探测结果。 */
const sourceResult = ref<SourceTestResult | null>(null)

/**
 * 探测官方与镜像的连通性，只做诊断，不修改任何设置。
 *
 * @returns 无
 */
async function testSource(): Promise<void> {
    if (sourceTesting.value) {
        return
    }
    sourceTesting.value = true
    try {
        sourceResult.value = await requestData<SourceTestResult>(
            createRequest('POST', '/models/source-test'),
        )
    } catch {
        sourceResult.value = null
    } finally {
        sourceTesting.value = false
    }
}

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
 * 应用镜像模式选择。
 *
 * @param value 下拉框原始值
 * @returns 无
 */
function onMirrorModeChange(value: string): void {
    if (value === 'official' || value === 'mirror') {
        emit('change', { hfMirrorMode: value })
    }
}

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
    { key: 'models', label: t('settings.network.module.models') },
    { key: 'pixiv', label: t('settings.network.module.pixiv') },
    { key: 'ai', label: t('settings.network.module.ai') },
    { key: 'updates', label: t('settings.network.module.updates') },
])
</script>

<template>
    <SettingsSection :title="t('settings.card.mirror')">
        <SettingsRow :label="t('settings.network.mirror')" control="grow">
            <PxSelect
                :model-value="settings.hfMirrorMode"
                :options="mirrorOptions"
                :max-width="200"
                @update:model-value="onMirrorModeChange"
            />
            <PxIconButton
                :label="t('settings.network.sourceTestAction')"
                :loading="sourceTesting"
                @click="testSource"
            >
                <PxIcon name="refresh" :size="16" />
            </PxIconButton>
        </SettingsRow>
        <p v-if="sourceResult" class="network__source" role="status">
            <span>{{ t('settings.network.sourceEffective', { base: sourceResult.current }) }}</span>
            <span
                class="network__source-item"
                :class="{ 'network__source-item--bad': !sourceResult.official.reachable }"
            >
                {{ t('settings.network.mirror.official') }}:
                {{
                    sourceResult.official.reachable
                        ? t('settings.network.sourceOk', { ms: sourceResult.official.latencyMs })
                        : t('settings.network.sourceFail', { reason: sourceResult.official.reason })
                }}
            </span>
            <span
                class="network__source-item"
                :class="{ 'network__source-item--bad': !sourceResult.mirror.reachable }"
            >
                {{ t('settings.network.mirror.mirror') }}:
                {{
                    sourceResult.mirror.reachable
                        ? t('settings.network.sourceOk', { ms: sourceResult.mirror.latencyMs })
                        : t('settings.network.sourceFail', { reason: sourceResult.mirror.reason })
                }}
            </span>
        </p>
    </SettingsSection>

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
/* 下载源诊断结果：窄屏自动换行，不撑破卡片。 */
.network__source {
    display: flex;
    flex-wrap: wrap;
    margin: var(--px-space-4) 0 0;
    gap: var(--px-space-4) var(--px-space-12);
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
}

.network__source-item--bad {
    color: var(--px-color-danger-fg);
}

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
