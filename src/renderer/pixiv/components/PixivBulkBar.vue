<script setup lang="ts">
import PxBulkBar from '../../design-system/components/PxBulkBar.vue'
import PxButton from '../../design-system/components/PxButton.vue'
import PxSpin from '../../design-system/components/PxSpin.vue'
import { t } from '../../util/i18n'

/**
 * 选中作品后的批量工具条。
 *
 * 外壳用共享的 `PxBulkBar`：位置、材质、`role="toolbar"` 与「全选」都由它统一；
 * 这里只放 Pixiv 的三个动作，具体调用哪个路由仍由宿主决定。
 */
const props = withDefaults(
    defineProps<{
        /** 已选作品数 */
        count: number
        /** 收藏写入中 */
        bookmarking?: boolean
        /** 允许批量收藏：未登录时关闭 */
        canBookmark?: boolean
        /** 允许批量下载 */
        canDownload?: boolean
        /** 当前已加载的作品数；用于「全选已加载」 */
        selectableCount?: number
    }>(),
    { bookmarking: false, canBookmark: true, canDownload: true, selectableCount: 0 },
)

/** 组件事件。 */
const emit = defineEmits<{
    /** 批量收藏或取消收藏 */
    bookmark: [bookmarked: boolean]
    /** 批量下载 */
    download: []
    /** 清空选择 */
    clear: []
    /** 全选当前已加载的作品 */
    'select-all': []
}>()
</script>

<template>
    <PxBulkBar
        :count="props.count"
        variant="bare"
        :busy="props.bookmarking"
        :selectable-count="props.selectableCount"
        :select-all-label="t('pixiv.bulk.selectAll')"
        :clear-label="t('pixiv.online.clear')"
        :label="t('pixiv.bulk.label')"
        @select-all="emit('select-all')"
        @clear="emit('clear')"
    >
        <template #info>
            <span class="bulk__count">
                {{ t('pixiv.bulk.selected', { count: props.count }) }}
            </span>
        </template>
        <template #actions>
            <PxSpin v-if="props.bookmarking" size="small" />
            <PxButton
                size="small"
                :disabled="!props.canBookmark || props.bookmarking"
                @click="emit('bookmark', true)"
            >
                {{ t('pixiv.bulk.bookmark') }}
            </PxButton>
            <PxButton
                size="small"
                :disabled="!props.canBookmark || props.bookmarking"
                @click="emit('bookmark', false)"
            >
                {{ t('pixiv.bulk.unbookmark') }}
            </PxButton>
            <PxButton
                type="primary"
                size="small"
                :disabled="!props.canDownload"
                @click="emit('download')"
            >
                {{ t('pixiv.bulk.download', { count: props.count }) }}
            </PxButton>
        </template>
    </PxBulkBar>
</template>

<style scoped>
.bulk__count {
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    font-variant-numeric: tabular-nums;
}
</style>
