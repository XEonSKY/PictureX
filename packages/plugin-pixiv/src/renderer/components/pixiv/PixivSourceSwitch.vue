<script setup lang="ts">
import { computed } from 'vue'
import { PxSegmented, type PxSegmentedItem } from '@xeonsky/app-ui'
import { t } from '@picturex/renderer/lib/i18n'

/**
 * 「本地 / 在线」分段滑块：页面唯一的数据来源开关。
 *
 * 钉在顶栏动作组里，作品库、作者页、标签页与搜索视图全部跟随它：
 * 本地只读本地库，在线直接读上游。不再有第二处来源入口。
 */
const props = defineProps<{
    /** 当前来源 */
    modelValue: 'local' | 'online'
}>()

/** 组件事件。 */
const emit = defineEmits<{
    /** 来源变化 */
    'update:modelValue': [value: 'local' | 'online']
}>()

/** 两个选项：本地在前、在线在后，滑块位置由它推导。 */
const items = computed<PxSegmentedItem[]>(() => [
    { value: 'local', label: t('pixiv.source.local') },
    { value: 'online', label: t('pixiv.source.online') },
])

/** 双向绑定：把分段控件的字符串值收窄回来源类型。 */
const selected = computed<string>({
    get: () => props.modelValue,
    set: (value) => emit('update:modelValue', value as 'local' | 'online'),
})
</script>

<template>
    <PxSegmented
        v-model="selected"
        class="source-switch"
        :items="items"
        :label="t('pixiv.source.label')"
    />
</template>

<style scoped>
/* 顶栏拖动区里不能拖窗，保持可点击。 */
.source-switch {
    -webkit-app-region: no-drag;
}
</style>
