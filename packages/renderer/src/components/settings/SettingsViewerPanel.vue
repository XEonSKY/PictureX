<script setup lang="ts">
import { computed } from 'vue'
import type { Settings } from '@picturex/contracts'
import { PxSelect, PxSwitch } from '@picturex/ui'
import { t } from '../../lib/i18n'
import SettingsRow from './SettingsRow.vue'
import SettingsSection from './SettingsSection.vue'

/** 组件属性：独立查看器分区的设置草稿。 */
const props = defineProps<{
    /** 当前设置草稿。 */
    settings: Settings
}>()

/** 组件事件：向父页面回传设置字段补丁。 */
const emit = defineEmits<{
    /** 回传设置字段补丁。 */
    change: [patch: Partial<Settings>]
}>()

/** 查看器默认缩放下拉选项。 */
const viewerZoomOptions = computed(() => [
    { label: t('settings.viewerDefaultZoom.fit'), value: 'fit' },
    { label: t('settings.viewerDefaultZoom.actual'), value: 'actual' },
])

/** 独立查看器开关。 */
const standaloneViewer = computed({
    get: () => props.settings.standaloneViewerEnabled,
    set: (value: boolean) => {
        emit('change', { standaloneViewerEnabled: value })
    },
})

/** 视频默认静音。 */
const videoMutedByDefault = computed({
    get: () => props.settings.videoMutedByDefault,
    set: (value: boolean) => {
        emit('change', { videoMutedByDefault: value })
    },
})

/**
 * 应用查看器默认缩放。
 *
 * @param value 下拉框原始值
 * @returns 无
 */
function onViewerZoomChange(value: string): void {
    if (value === 'fit' || value === 'actual') {
        emit('change', { viewerDefaultZoom: value })
    }
}
</script>

<template>
    <SettingsSection :title="t('settings.viewer.title')" :hint="t('settings.viewer.hint')" wide>
        <SettingsRow
            :label="t('settings.viewer.associate')"
            :hint="t('settings.viewer.associateHint')"
        >
            <PxSwitch v-model="standaloneViewer" :aria-label="t('settings.viewer.associate')" />
        </SettingsRow>
        <SettingsRow
            :label="t('settings.viewerDefaultZoom')"
            :hint="t('settings.viewerDefaultZoomHint')"
        >
            <PxSelect
                :model-value="settings.viewerDefaultZoom"
                :options="viewerZoomOptions"
                :max-width="200"
                @update:model-value="onViewerZoomChange"
            />
        </SettingsRow>
        <SettingsRow
            :label="t('settings.videoMutedByDefault')"
            :hint="t('settings.videoMutedByDefaultHint')"
        >
            <PxSwitch
                v-model="videoMutedByDefault"
                :aria-label="t('settings.videoMutedByDefault')"
            />
        </SettingsRow>
    </SettingsSection>
</template>
