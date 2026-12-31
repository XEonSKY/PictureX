<script setup lang="ts">
import { computed } from 'vue'
import PxSegmented from '../design-system/components/PxSegmented.vue'
import type { PxSegmentedItem } from '../design-system/components/types.ts'
import { assetLayouts, type AssetLayout } from '../util/asset-layout'
import { t } from '../util/i18n'

/** 组件属性。 */
const props = withDefaults(
    defineProps<{
        /** 当前布局 */
        modelValue: AssetLayout
        /** 分段控件尺寸；Pixiv 页面工具条统一用 md，与下拉/按钮保持同高 */
        size?: 'sm' | 'md'
    }>(),
    { size: 'sm' },
)

/** 组件事件。 */
const emit = defineEmits<{
    /** 同步当前布局 */
    'update:modelValue': [layout: AssetLayout]
}>()

/** 三种布局的图标与提示文案。 */
const viewIcons: Record<AssetLayout, { icon: 'masonry' | 'grid' | 'list'; key: string }> = {
    masonry: { icon: 'masonry', key: 'asset.layout.masonry' },
    grid: { icon: 'grid', key: 'asset.layout.grid' },
    list: { icon: 'list', key: 'asset.layout.list' },
}

/** 分段项：顺序与共享偏好一致，图标右侧显示布局名称，窄屏也便于辨认。 */
const options = computed<PxSegmentedItem[]>(() =>
    assetLayouts.map((layout) => ({
        value: layout,
        icon: viewIcons[layout].icon,
        label: t(viewIcons[layout].key),
        ariaLabel: t(viewIcons[layout].key),
    })),
)

/**
 * 切换到目标布局。
 *
 * @param value 目标布局
 * @returns 无
 */
function select(value: string): void {
    if (value !== props.modelValue && assetLayouts.includes(value as AssetLayout)) {
        emit('update:modelValue', value as AssetLayout)
    }
}
</script>

<template>
    <PxSegmented
        class="view-switch"
        :size="props.size"
        :model-value="props.modelValue"
        :items="options"
        :label="t('asset.layout')"
        @update:model-value="select"
    />
</template>

<style scoped>
/* 分段控制器自带底板与滑块；这里只保证在工具条里不被压缩。 */
.view-switch {
    flex: 0 0 auto;
}
</style>
