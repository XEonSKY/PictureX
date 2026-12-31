<script setup lang="ts">
import { computed } from 'vue'
import PxTabs from '../../design-system/components/PxTabs.vue'
import type { PxTabItem } from '../../design-system/components/types.ts'
import { t } from '../../util/i18n'
import type { AlbumTab } from './types'

/** 组件属性。 */
const props = defineProps<{
    /** 全部页签。 */
    tabs: readonly AlbumTab[]
    /** 当前页签。 */
    active: AlbumTab
}>()

const emit = defineEmits<{
    /** 切换页签。 */
    select: [tab: AlbumTab]
}>()

/** 页签图标：每个页签一个独立语义，避免同一行出现重复图形。 */
const tabIcons: Record<AlbumTab, string> = {
    assets: 'picture',
    favorites: 'star',
    groups: 'grid',
    tags: 'tag',
    trash: 'trash',
    settings: 'settings',
}

/** 页签项：文案与图标统一走本地化与图标白名单，横向滚动交给 PxTabs 容器。 */
const items = computed<PxTabItem[]>(() =>
    props.tabs.map((key) => ({ value: key, label: t(`tab.${key}`), icon: tabIcons[key] })),
)

/** 双向绑定：把页签值收窄回相册页签类型。 */
const selected = computed<string>({
    get: () => props.active,
    set: (value) => emit('select', value as AlbumTab),
})
</script>

<template>
    <PxTabs
        v-model="selected"
        class="tabs"
        variant="pill"
        :items="items"
        :label="t('tab.sections')"
    />
</template>

<style scoped>
/* 只在页面级提供外边距：上边距拉开与页头的距离，下边距留给内容区自己。 */
.tabs {
    flex: 0 0 auto;
    margin: var(--px-space-12) var(--px-page-gutter) 0;
}

@media (max-width: 599px) {
    .tabs {
        margin-inline: var(--px-space-12);
        border-radius: var(--px-radius-20);
    }
}
</style>
