<script setup lang="ts">
import { computed } from 'vue'
import { PxSegmented, type PxSegmentedItem } from '../design-system'
import { assetLayouts, type AssetLayout } from '../util/asset-layout'
import { t } from '../util/i18n'

/** 组件属性。 */
const props = defineProps<{
    /** 当前页面 */
    modelValue: AssetLayout
}>()

/** 组件事件。 */
const emit = defineEmits<{
    /** 同步当前页面 */
    'update:modelValue': [layout: AssetLayout]
}>()

/** 三个页面的图标与提示文案。 */
const viewIcons: Record<AssetLayout, { icon: 'masonry' | 'grid' | 'list'; key: string }> = {
    masonry: { icon: 'masonry', key: 'asset.layout.masonry' },
    grid: { icon: 'grid', key: 'asset.layout.grid' },
    list: { icon: 'list', key: 'asset.layout.list' },
}

/** 分段控件选项：只留图标，省下的横向空间留给工具行其它操作。 */
const items = computed<PxSegmentedItem[]>(() =>
    assetLayouts.map((layout) => ({
        value: layout,
        icon: viewIcons[layout].icon,
        ariaLabel: t(viewIcons[layout].key),
    })),
)

/** 双向绑定：把分段控件的字符串值收窄回页面类型。 */
const selected = computed<string>({
    get: () => props.modelValue,
    set: (value) => emit('update:modelValue', value as AssetLayout),
})
</script>

<template>
    <PxSegmented v-model="selected" class="view-switch" :items="items" :label="t('asset.layout')" />
</template>

<style scoped>
/* 工具栏里与 40px 控件同高，靠右对齐。 */
.view-switch {
    flex: 0 0 auto;
}
</style>
