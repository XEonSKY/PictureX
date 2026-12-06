<script setup lang="ts">
import { computed } from 'vue'
import type { Settings } from '@picturex/contracts'
import { PxSelect, PxSwitch } from '@picturex/ui'
import { t } from '../../lib/i18n'
import SettingsRow from './SettingsRow.vue'
import SettingsSection from './SettingsSection.vue'

/** 组件属性：索引与搜索分区的设置草稿。 */
const props = defineProps<{
    /** 当前设置草稿。 */
    settings: Settings
}>()

/** 组件事件：向父页面回传设置字段补丁。 */
const emit = defineEmits<{
    /** 回传设置字段补丁。 */
    change: [patch: Partial<Settings>]
}>()

/** AI 索引方式下拉选项。 */
const taggingModeOptions = computed(() => [
    { label: t('ai.mode.zeroShot'), value: 'zero-shot' },
    { label: t('ai.mode.generative'), value: 'generative' },
])

/** 翻译挡位选项：只列已接入 ONNX 的两档，避免给出下不动的选项。 */
const tierOptions = computed(() => [
    { label: t('settings.queryTranslationModelLight'), value: 'qwen3-0.6b' },
    { label: t('settings.queryTranslationModelHeavy'), value: 'qwen3-1.7b' },
])

/** 自动建立索引双向绑定。 */
const autoIndex = computed({
    get: () => props.settings.autoIndex,
    set: (value: boolean) => {
        emit('change', { autoIndex: value })
    },
})

/** 导出索引缓存双向绑定。 */
const vectorCacheExport = computed({
    get: () => props.settings.vectorCacheExport,
    set: (value: boolean) => {
        emit('change', { vectorCacheExport: value })
    },
})

/** 查询翻译双向绑定。 */
const queryTranslation = computed({
    get: () => props.settings.queryTranslation,
    set: (value: boolean) => {
        emit('change', { queryTranslation: value })
    },
})

/** 查询翻译挡位双向绑定。 */
const queryTranslationModel = computed({
    get: () => props.settings.queryTranslationModel,
    set: (value: string) => {
        const tier = value === 'qwen3-1.7b' ? 'qwen3-1.7b' : 'qwen3-0.6b'
        emit('change', { queryTranslationModel: tier })
    },
})

/** 翻译挡位的禁用原因：翻译关闭时不可选。 */
const tierDisabledReason = computed<string>(() =>
    props.settings.queryTranslation ? '' : t('settings.locked.queryTranslationOff'),
)

/**
 * 应用 AI 索引方式。
 *
 * @param value 索引方式标识
 * @returns 无
 */
function onTaggingModeChange(value: string): void {
    if (value === 'zero-shot' || value === 'generative') {
        emit('change', { taggingMode: value })
    }
}
</script>

<template>
    <SettingsSection :title="t('settings.group.index')" :hint="t('settings.card.indexHint')">
        <SettingsRow :label="t('settings.taggingMode')" :hint="t('settings.taggingModeHint')">
            <PxSelect
                :model-value="settings.taggingMode"
                :options="taggingModeOptions"
                :max-width="200"
                @update:model-value="onTaggingModeChange"
            />
        </SettingsRow>
        <SettingsRow :label="t('settings.autoIndex')" :hint="t('settings.autoIndexHint')">
            <PxSwitch v-model="autoIndex" :aria-label="t('settings.autoIndex')" />
        </SettingsRow>
        <SettingsRow
            :label="t('settings.vectorCacheExport')"
            :hint="t('settings.vectorCacheExportHint')"
        >
            <PxSwitch v-model="vectorCacheExport" :aria-label="t('settings.vectorCacheExport')" />
        </SettingsRow>
    </SettingsSection>

    <SettingsSection :title="t('settings.card.translation')">
        <SettingsRow
            :label="t('settings.queryTranslation')"
            :hint="t('settings.queryTranslationHint')"
        >
            <PxSwitch v-model="queryTranslation" :aria-label="t('settings.queryTranslation')" />
        </SettingsRow>
        <SettingsRow
            :label="t('settings.queryTranslationModel')"
            :hint="t('settings.queryTranslationModelHint')"
            :disabled-reason="tierDisabledReason"
        >
            <PxSelect
                :model-value="settings.queryTranslationModel"
                :options="tierOptions"
                :max-width="220"
                :disabled="!settings.queryTranslation"
                @update:model-value="queryTranslationModel = $event"
            />
        </SettingsRow>
    </SettingsSection>
</template>
