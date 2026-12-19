<script setup lang="ts">
import type { AssetSummary } from '../../contracts'
import { PxEmpty } from '../../design-system'
import { computed, ref } from 'vue'
import type { AssetLayout } from '../../util/asset-layout'
import { t } from '../../util/i18n'
import AssetBrowser from '../asset-view/AssetBrowser.vue'
import AssetViewSwitch from '../AssetViewSwitch.vue'
import AlbumSearchBar from './AlbumSearchBar.vue'

/** 组件属性。 */
const props = defineProps<{
    /** 检索结果列表。 */
    items: AssetSummary[]
    /** 是否还有下一页。 */
    hasMore: boolean
    /** 是否正在加载下一页。 */
    loadingMore: boolean
    /** 缩略图版本号。 */
    thumbRevision: number
    /** 检索请求是否进行中。 */
    searching: boolean
    /** 相册 id，用于视口预热缩略图。 */
    albumId: string
    /** 检索结果总数，用于虚拟滚动条。 */
    total?: number
    /** 受控选中集合（资产 ID），由宿主页面持有。 */
    selectedIds?: string[]
    /** 当前窗口在完整列表中的起始下标。 */
    startIndex?: number
}>()

/**
 * 当前页面（矩阵 / 瀑布流 / 列表）双向绑定。
 *
 * 检索页签与资产页签共用同一个当前页面，切换交给宿主页面处理。
 */
const layout = defineModel<AssetLayout>('layout', { required: true })

/** 搜索关键词双向绑定。 */
const search = defineModel<string>('search', { default: '' })

/** 语义检索开关双向绑定。 */
const semantic = defineModel<boolean>('semantic', { default: false })

/** 组件事件。 */
const emit = defineEmits<{
    /** 打开查看器。 */
    open: [index: number]
    /** 切换收藏。 */
    favorite: [asset: AssetSummary]
    /** 请求删除素材。 */
    remove: [asset: AssetSummary]
    /** 选择集变化，键为资产 ID。 */
    'selection-change': [ids: string[]]
    /** 请求素材右键菜单。 */
    'context-menu': [payload: { asset: AssetSummary; x: number; y: number }]
    /** 关键词防抖结束或语义开关切换后请求重新检索。 */
    search: [query: { search: string; semantic: boolean }]
    /** 请求加载更多。 */
    'load-more': []
    /** 视口预热生成了新缩略图。 */
    'thumbs-warmed': []
    /** 请求直接跳到完整列表的某个下标。 */
    seek: [index: number]
}>()

const searchBar = ref<InstanceType<typeof AlbumSearchBar> | null>(null)

/** 关键词是否非空；仅用于切换结果行与空状态文案，不触发检索。 */
const hasQuery = computed<boolean>(() => search.value.trim().length > 0)

/** 空状态说明：未输入与无结果两种文案。 */
const emptyDescription = computed<string>(() =>
    hasQuery.value ? t('search.resultEmpty') : t('search.empty'),
)

defineExpose({
    /**
     * 聚焦搜索输入框。
     *
     * @returns 无
     */
    focusSearch: (): void => {
        searchBar.value?.focus()
    },
})
</script>

<template>
    <div class="search-panel__bar">
        <AlbumSearchBar
            ref="searchBar"
            v-model="search"
            v-model:semantic="semantic"
            :loading="props.searching"
            @submit="emit('search', $event)"
        />
    </div>
    <div v-if="hasQuery" class="search-panel__summary">
        <span class="search-panel__count">
            {{ t('search.count', { count: props.items.length }) }}
        </span>
        <AssetViewSwitch v-model="layout" />
    </div>
    <AssetBrowser
        v-if="props.items.length > 0"
        :items="props.items"
        :layout="layout"
        :has-more="props.hasMore"
        :loading-more="props.loadingMore"
        :thumb-revision="props.thumbRevision"
        :album-id="props.albumId"
        :total="props.total"
        :selected-ids="props.selectedIds"
        :start-index="props.startIndex ?? 0"
        @open="emit('open', $event)"
        @favorite="emit('favorite', $event)"
        @remove="emit('remove', $event)"
        @selection-change="emit('selection-change', $event)"
        @context-menu="emit('context-menu', $event)"
        @load-more="emit('load-more')"
        @thumbs-warmed="emit('thumbs-warmed')"
        @seek="emit('seek', $event)"
    />
    <div v-else class="px-empty-fill">
        <PxEmpty :description="emptyDescription" />
        <p v-if="!hasQuery" class="search-panel__hint">{{ t('search.emptyHint') }}</p>
    </div>
</template>

<style scoped>
.search-panel__bar {
    display: flex;
    align-items: center;
    padding: var(--px-space-12) var(--px-page-gutter) 0;
}

/* 搜索标签页把输入框拉到整行宽度，高度与工具栏控件保持一致。 */
.search-panel__bar .search-bar {
    min-height: var(--px-control-h-sm);
    flex: 1 1 auto;
}

.search-panel__summary {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--px-space-12);
    padding: var(--px-space-8) var(--px-page-gutter) 0;
}

.search-panel__count {
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    font-variant-numeric: tabular-nums;
}

.search-panel__hint {
    margin: var(--px-space-8) 0 0;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    text-align: center;
}
</style>
