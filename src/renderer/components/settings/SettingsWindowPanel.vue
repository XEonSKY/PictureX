<script setup lang="ts">
import { computed } from 'vue'
import type { Settings } from '../../contracts'
import PxSwitch from '../../design-system/components/PxSwitch.vue'
import { t } from '../../util/i18n'
import SettingsRow from './SettingsRow.vue'
import SettingsSection from './SettingsSection.vue'

/** 组件属性：窗口与启动分区的设置草稿。 */
const props = defineProps<{
    /** 当前设置草稿。 */
    settings: Settings
}>()

/** 组件事件：向父页面回传设置字段补丁。 */
const emit = defineEmits<{
    /** 回传设置字段补丁。 */
    change: [patch: Partial<Settings>]
}>()

/** 关闭到托盘双向绑定。 */
const closeToTray = computed({
    get: () => props.settings.closeToTray,
    set: (value: boolean) => {
        emit('change', { closeToTray: value })
    },
})

/** 开机自启双向绑定。 */
const launchAtLogin = computed({
    get: () => props.settings.launchAtLogin,
    set: (value: boolean) => {
        emit('change', { launchAtLogin: value })
    },
})

/** 启动时最小化双向绑定。 */
const startMinimized = computed({
    get: () => props.settings.startMinimized,
    set: (value: boolean) => {
        emit('change', { startMinimized: value })
    },
})
</script>

<template>
    <SettingsSection :title="t('settings.group.window')">
        <SettingsRow :label="t('settings.closeToTray')" :hint="t('settings.closeToTrayHint')">
            <PxSwitch v-model="closeToTray" :aria-label="t('settings.closeToTray')" />
        </SettingsRow>
        <SettingsRow :label="t('settings.launchAtLogin')" :hint="t('settings.launchAtLoginHint')">
            <PxSwitch v-model="launchAtLogin" :aria-label="t('settings.launchAtLogin')" />
        </SettingsRow>
        <SettingsRow :label="t('settings.startMinimized')" :hint="t('settings.startMinimizedHint')">
            <PxSwitch v-model="startMinimized" :aria-label="t('settings.startMinimized')" />
        </SettingsRow>
    </SettingsSection>
</template>
