<script setup lang="ts">
import { computed } from 'vue'
import type { Settings } from '../../contracts'
import PxSelect from '../../design-system/components/PxSelect.vue'
import PxSlider from '../../design-system/components/PxSlider.vue'
import PxSwitch from '../../design-system/components/PxSwitch.vue'
import { assetLayouts, useAssetLayout } from '../../util/asset-layout'
import { useAssetSort } from '../../util/asset-sort'
import { t } from '../../util/i18n'
import SettingsRow from './SettingsRow.vue'
import SettingsSection from './SettingsSection.vue'

/** 组件属性：浏览与查看分区的设置草稿。 */
const props = defineProps<{
    /** 当前设置草稿。 */
    settings: Settings
}>()

/** 组件事件：向父页面回传设置字段补丁。 */
const emit = defineEmits<{
    /** 回传设置字段补丁。 */
    change: [patch: Partial<Settings>]
}>()

/** 跨页面共享的资产布局偏好。 */
const assetLayout = useAssetLayout()

/** 跨页面共享的资产排序偏好。 */
const { field: assetSortField, direction: assetSortDirection } = useAssetSort()

/** 布局下拉选项。 */
const layoutOptions = computed(() =>
    assetLayouts.map((value) => ({ label: t(`asset.layout.${value}`), value })),
)

/** 排序字段下拉选项。 */
const sortOptions = computed(() => [
    { label: t('toolbar.sort.takenAt'), value: 'takenAt' },
    { label: t('toolbar.sort.addedAt'), value: 'addedAt' },
    { label: t('toolbar.sort.seq'), value: 'seq' },
])

/** 排序方向下拉选项。 */
const directionOptions = computed(() => [
    { label: t('toolbar.order.asc'), value: 'asc' },
    { label: t('toolbar.order.desc'), value: 'desc' },
])

/** 严格清晰度开关双向绑定。 */
const strictThumbnails = computed({
    get: () => props.settings.strictThumbnails,
    set: (value: boolean) => {
        emit('change', { strictThumbnails: value })
    },
})

/** 删除前确认双向绑定。 */
const confirmBeforeDelete = computed({
    get: () => props.settings.confirmBeforeDelete,
    set: (value: boolean) => {
        emit('change', { confirmBeforeDelete: value })
    },
})

/** 相似图片阈值双向绑定。 */
const similarThreshold = computed({
    get: () => props.settings.similarThreshold,
    set: (value: number) => {
        emit('change', { similarThreshold: value })
    },
})

/**
 * 应用布局选择，同时更新共享偏好与默认设置。
 *
 * @param value 下拉框原始值
 * @returns 无
 */
function onLayoutChange(value: string): void {
    if (value === 'grid' || value === 'masonry' || value === 'list') {
        // 布局偏好由 asset-layout 的共享偏好统一持久化，设置里的同名默认值已删除，避免两处状态互相覆盖。
        assetLayout.value = value
    }
}

/**
 * 应用排序字段选择，同时更新共享偏好与默认设置。
 *
 * @param value 下拉框原始值
 * @returns 无
 */
function onSortChange(value: string): void {
    if (value === 'takenAt' || value === 'addedAt' || value === 'seq') {
        assetSortField.value = value
        emit('change', { defaultSort: value })
    }
}

/**
 * 应用排序方向选择，同时更新共享偏好与默认设置。
 *
 * @param value 下拉框原始值
 * @returns 无
 */
function onDirectionChange(value: string): void {
    if (value === 'asc' || value === 'desc') {
        assetSortDirection.value = value
        emit('change', { defaultDirection: value })
    }
}
</script>

<template>
    <SettingsSection :title="t('settings.card.grid')">
        <SettingsRow :label="t('asset.layout')" :hint="t('settings.layoutHint')">
            <PxSelect
                :model-value="assetLayout"
                :options="layoutOptions"
                :max-width="200"
                @update:model-value="onLayoutChange"
            />
        </SettingsRow>
        <SettingsRow
            :label="t('settings.strictThumbnails')"
            :hint="t('settings.strictThumbnailsHint')"
        >
            <PxSwitch v-model="strictThumbnails" :aria-label="t('settings.strictThumbnails')" />
        </SettingsRow>
        <SettingsRow :label="t('toolbar.sort')" :hint="t('settings.sortHint')">
            <PxSelect
                :model-value="assetSortField"
                :options="sortOptions"
                :max-width="160"
                @update:model-value="onSortChange"
            />
            <PxSelect
                :model-value="assetSortDirection"
                :options="directionOptions"
                :max-width="140"
                @update:model-value="onDirectionChange"
            />
        </SettingsRow>
    </SettingsSection>

    <SettingsSection :title="t('settings.card.similar')">
        <SettingsRow
            :label="t('settings.similarThreshold')"
            :hint="t('settings.similarThresholdHint')"
            control="grow"
        >
            <PxSlider v-model="similarThreshold" :min="50" :max="100" />
            <span class="settings-value">{{ similarThreshold }}%</span>
        </SettingsRow>
        <SettingsRow :label="t('settings.confirmDelete')" :hint="t('settings.confirmDeleteHint')">
            <PxSwitch v-model="confirmBeforeDelete" :aria-label="t('settings.confirmDelete')" />
        </SettingsRow>
    </SettingsSection>
</template>

<style scoped>
/* 滑杆在行内占满剩余宽度，百分比数值保持贴边。 */
:deep(.ant-slider) {
    min-width: 0;
    flex: 1 1 auto;
}

.settings-value {
    flex: 0 0 auto;
    min-width: 40px;
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    line-height: 18px;
    font-variant-numeric: tabular-nums;
    text-align: end;
}
</style>
