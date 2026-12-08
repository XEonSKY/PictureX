<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { PluginSettingsForm, PluginSummary } from '@picturex/contracts'
import { PxDialog, PxSchemaForm } from '@xeonsky/app-ui'
import { getPluginSettings, updatePluginSettings } from '../../lib/engine'
import { t } from '../../lib/i18n'
import { describeIpcError } from '../../lib/ipc-error'

/**
 * 插件设置对话框。
 *
 * 表单由插件声明的 `contributes.settings` 驱动：这里只负责读写与错误提示，
 * 控件与取值校验在宿主侧统一处理，插件升级新增字段不需要改界面。
 */
const props = defineProps<{
    /** 是否显示 */
    open: boolean
    /** 目标插件；为 null 时不加载 */
    plugin: PluginSummary | null
}>()

const emit = defineEmits<{
    /** 关闭对话框 */
    close: []
}>()

const form = ref<PluginSettingsForm | null>(null)
const values = ref<Record<string, unknown>>({})
const loading = ref(false)
const saving = ref(false)
const error = ref<string | null>(null)

/** 对话框标题：带上插件名，避免多个设置窗口分不清。 */
const title = computed<string>(() =>
    props.plugin
        ? t('settings.plugins.settingsTitle', { name: props.plugin.name })
        : t('settings.plugins.settings'),
)

/**
 * 读取插件设置。切换插件或重新打开时都从引擎取一份最新值。
 *
 * @returns 无
 */
async function load(): Promise<void> {
    const target = props.plugin
    if (!target) {
        return
    }
    loading.value = true
    error.value = null
    try {
        const state = await getPluginSettings(target.id)
        form.value = state.form
        values.value = state.values
    } catch (caught) {
        error.value = describeIpcError(caught, t('common.error'))
        form.value = null
    } finally {
        loading.value = false
    }
}

/**
 * 保存设置并关闭。
 *
 * @returns 无
 */
async function save(): Promise<void> {
    const target = props.plugin
    if (!target || saving.value) {
        return
    }
    saving.value = true
    error.value = null
    try {
        const state = await updatePluginSettings(target.id, values.value)
        form.value = state.form
        values.value = state.values
        emit('close')
    } catch (caught) {
        error.value = describeIpcError(caught, t('settings.plugins.settingsSaveFailed'))
    } finally {
        saving.value = false
    }
}

watch(
    () => [props.open, props.plugin?.id] as const,
    ([open]) => {
        if (open) {
            void load()
            return
        }
        form.value = null
        values.value = {}
        error.value = null
    },
    { immediate: true },
)
</script>

<template>
    <PxDialog
        :open="props.open"
        :title="title"
        :ok-text="t('common.save')"
        :cancel-text="t('common.cancel')"
        :confirm-loading="saving"
        :ok-disabled="loading || form === null"
        @confirm="save"
        @cancel="emit('close')"
    >
        <div class="plugin-settings">
            <p v-if="loading" class="plugin-settings__hint" role="status">
                {{ t('common.loading') }}
            </p>
            <p v-if="error" class="plugin-settings__error" role="alert">{{ error }}</p>
            <PxSchemaForm
                v-if="form && form.fields.length > 0"
                :fields="form.fields"
                v-model="values"
            />
            <p v-else-if="!loading && form" class="plugin-settings__hint">
                {{ t('settings.plugins.settingsEmpty') }}
            </p>
        </div>
    </PxDialog>
</template>

<style scoped>
.plugin-settings {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-12);
    min-width: 0;
}

.plugin-settings__hint {
    margin: 0;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
}

.plugin-settings__error {
    margin: 0;
    color: var(--px-color-danger-fg);
    font-size: var(--px-font-size-12);
}
</style>
