<script setup lang="ts">
import { computed } from 'vue'
import type { Settings } from '@picturex/contracts'
import { PxSwitch } from '@picturex/ui'
import { t } from '../../lib/i18n'
import SettingsRow from './SettingsRow.vue'
import SettingsSection from './SettingsSection.vue'

/** 组件属性：扩展功能的全局开关。 */
const props = defineProps<{
    /** 当前设置草稿。 */
    settings: Settings
}>()

/** 组件事件：向父页面回传设置字段补丁。 */
const emit = defineEmits<{
    /** 回传设置字段补丁。 */
    change: [patch: Partial<Settings>]
}>()

/** Pixiv 功能开关。 */
const pixivEnabled = computed({
    get: () => props.settings.pixivEnabled,
    set: (value: boolean) => {
        emit('change', { pixivEnabled: value })
    },
})

/** 独立查看器开关。 */
const standaloneViewer = computed({
    get: () => props.settings.standaloneViewerEnabled,
    set: (value: boolean) => {
        emit('change', { standaloneViewerEnabled: value })
    },
})
</script>

<template>
    <SettingsSection
        :title="t('settings.extensions.title')"
        :hint="t('settings.extensions.hint')"
        wide
    >
        <SettingsRow
            :label="t('settings.extensions.pixiv')"
            :hint="t('settings.extensions.pixivHint')"
        >
            <PxSwitch v-model="pixivEnabled" :aria-label="t('settings.extensions.pixiv')" />
        </SettingsRow>
        <SettingsRow
            :label="t('settings.extensions.standaloneViewer')"
            :hint="t('settings.extensions.standaloneViewerHint')"
        >
            <PxSwitch
                v-model="standaloneViewer"
                :aria-label="t('settings.extensions.standaloneViewer')"
            />
        </SettingsRow>
    </SettingsSection>
</template>
