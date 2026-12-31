<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import type { GlobalTag } from '../contracts'
import PxButton from '../design-system/components/PxButton.vue'
import PxIcon from '../design-system/components/PxIcon.vue'
import PxIconButton from '../design-system/components/PxIconButton.vue'
import PxPopover from '../design-system/components/PxPopover.vue'
import PxSelect from '../design-system/components/PxSelect.vue'
import PxToolbar from '../design-system/components/PxToolbar.vue'
import AssetFilterCard from './AssetFilterCard.vue'
import type { AssetLayout } from '../util/asset-layout'
import { useAssetSort } from '../util/asset-sort'
import { ensureGlobalTags, useGlobalTags } from '../util/global-tags'
import { t } from '../util/i18n'
import AssetViewSwitch from './AssetViewSwitch.vue'

/** 工具栏接受的排序字段。 */
type AssetSort = 'takenAt' | 'addedAt' | 'seq'

/** 工具栏接受的排序方向。 */
type SortDirection = 'asc' | 'desc'

/** 任一控件变化后回传的筛选快照。 */
interface AssetFilters {
    tagIds: string[]
    favorite: boolean
    sort: AssetSort
    direction: SortDirection
}

/** 关键词输入防抖时长，单位毫秒。 */
const DEBOUNCE_MS = 250

/** 组件属性。 */
const props = defineProps<{
    /** 目标相册 ID。 */
    albumId: number
}>()

/** 检索关键词双向绑定。 */
const search = defineModel<string>('search', { default: '' })

/**
 * 当前页面（矩阵 / 瀑布流 / 列表）双向绑定。
 *
 * 工具栏不自己切换页面：只把目标页面抛给宿主页面，由宿主保存旧页滚动位置后再切。
 */
const layout = defineModel<AssetLayout>('layout', { required: true })

/** 组件事件：筛选快照变化与检索请求。 */
const emit = defineEmits<{
    /** 筛选条件变化。 */
    change: [filters: AssetFilters]
    /** 关键词防抖结束或重置后请求重新检索。 */
    search: [query: { search: string }]
}>()

/**
 * 筛选标签，空数组表示不限；多选语义为同时命中。
 *
 * 由页面双向绑定：标签筛选条与工具栏多选器共用同一份状态，
 * 任一侧清除都会回写到这里，避免两处显示不一致。
 */
const tagIds = defineModel<string[]>('tagIds', { default: () => [] })

/** 是否只看收藏。 */
const favorite = ref(false)

/** 筛选卡片是否展开。 */
const filterOpen = ref(false)

/** 自增即请求筛选卡聚焦关键词输入框。 */
const focusRequest = ref(0)

/** 待触发的防抖定时器。 */
let timer: number | undefined

const { field: sort, direction } = useAssetSort()

const { items: globalTags } = useGlobalTags()

/** 全局标签库；筛选跨相册生效。 */
const tags = computed<GlobalTag[]>(() => globalTags.value)

/** 排序字段下拉选项。 */
const sortOptions = computed(() => [
    { label: t('toolbar.sort.takenAt'), value: 'takenAt' },
    { label: t('toolbar.sort.addedAt'), value: 'addedAt' },
    { label: t('toolbar.sort.seq'), value: 'seq' },
])

/** 是否已应用任一筛选条件，用于在图标按钮上叠状态圆点。 */
const filterActive = computed(() => tagIds.value.length > 0 || favorite.value)

/**
 * 回传当前筛选快照。
 *
 * @returns 无
 */
function emitChange(): void {
    emit('change', {
        tagIds: [...tagIds.value],
        favorite: favorite.value,
        sort: sort.value,
        direction: direction.value,
    })
}

/**
 * 取消待触发的防抖定时器。
 *
 * @returns 无
 */
function clearTimer(): void {
    if (timer !== undefined) {
        window.clearTimeout(timer)
        timer = undefined
    }
}

/**
 * 立即发出当前关键词的文本检索请求并取消待触发的防抖。
 *
 * @param value 待检索的关键词，缺省取当前模型值
 * @returns 无
 */
function flushSearch(value: string = search.value): void {
    clearTimer()
    emit('search', { search: value.trim() })
}

/**
 * 把下拉返回值收敛为合法排序字段。
 *
 * @param value 下拉框抛出的原始值
 * @returns 无
 */
function onSortChange(value: string): void {
    if (value === 'takenAt' || value === 'addedAt' || value === 'seq') {
        sort.value = value
    }
}

/**
 * 设置排序方向。
 *
 * @param next 目标方向
 * @returns 无
 */
function setDirection(next: SortDirection): void {
    direction.value = next
}

/**
 * 清空标签、收藏与关键词筛选，把排序恢复为拍摄时间倒序，并立即重新检索。
 *
 * @returns 无
 */
function resetFilters(): void {
    tagIds.value = []
    favorite.value = false
    sort.value = 'takenAt'
    direction.value = 'desc'
    search.value = ''
    // 重置不等防抖，立即回到普通列表。
    flushSearch('')
}

/**
 * 载入全局标签，并在标签失效时清空当前选择。
 *
 * @returns 无
 */
async function loadTags(): Promise<void> {
    if (!props.albumId) {
        return
    }
    await ensureGlobalTags()
    if (tagIds.value.length === 0) {
        return
    }
    const valid = new Set(tags.value.map((tag) => tag.id))
    const kept = tagIds.value.filter((id) => valid.has(id))
    if (kept.length !== tagIds.value.length) {
        tagIds.value = kept
    }
}

watch(
    () => props.albumId,
    () => {
        void loadTags()
    },
    { immediate: true },
)

watch(tags, () => {
    if (tagIds.value.length === 0) {
        return
    }
    const valid = new Set(tags.value.map((tag) => tag.id))
    const kept = tagIds.value.filter((id) => valid.has(id))
    if (kept.length !== tagIds.value.length) {
        tagIds.value = kept
    }
})

watch([tagIds, favorite, sort, direction], () => {
    emitChange()
})

// 关键词走 250ms 防抖：筛选卡只负责输入，何时检索由工具栏决定。
watch(search, () => {
    clearTimer()
    timer = window.setTimeout(() => {
        timer = undefined
        flushSearch()
    }, DEBOUNCE_MS)
})

onBeforeUnmount(() => {
    clearTimer()
})

defineExpose({
    /**
     * 打开筛选卡片并聚焦其中的关键词输入框。
     *
     * @returns 无
     */
    focusSearch: async (): Promise<void> => {
        filterOpen.value = true
        await nextTick()
        focusRequest.value += 1
    },
})
</script>

<template>
    <PxToolbar class="toolbar" align="between">
        <template #left>
            <PxPopover v-model:open="filterOpen" placement="bottomLeft">
                <template #trigger>
                    <PxIconButton
                        class="toolbar__filter-button"
                        :label="t('toolbar.filter')"
                        :aria-expanded="filterOpen"
                    >
                        <PxIcon name="filter" :size="16" />
                        <span v-if="filterActive" class="toolbar__filter-dot" aria-hidden="true" />
                    </PxIconButton>
                </template>

                <AssetFilterCard
                    v-model:search="search"
                    v-model:tag-ids="tagIds"
                    v-model:favorite="favorite"
                    :search-placeholder="t('toolbar.filterSearch')"
                    :tag-label="t('tab.tags')"
                    :tag-placeholder="t('tags.searchAdd')"
                    :favorite-label="t('toolbar.favorite')"
                    :reset-label="t('toolbar.reset')"
                    :focus-request="focusRequest"
                    @submit="flushSearch()"
                    @reset="resetFilters"
                >
                    <div class="filter-card__row">
                        <span class="filter-card__label">{{ t('toolbar.sort') }}</span>
                        <PxSelect
                            :model-value="sort"
                            size="small"
                            :options="sortOptions"
                            @update:model-value="onSortChange"
                        />
                    </div>

                    <div class="filter-card__order" role="group">
                        <PxButton
                            class="filter-card__order-item"
                            :class="{ 'filter-card__order-item--active': direction === 'asc' }"
                            type="text"
                            size="small"
                            :aria-pressed="direction === 'asc'"
                            @click="setDirection('asc')"
                        >
                            {{ t('toolbar.order.asc') }}
                        </PxButton>
                        <PxButton
                            class="filter-card__order-item"
                            :class="{ 'filter-card__order-item--active': direction === 'desc' }"
                            type="text"
                            size="small"
                            :aria-pressed="direction === 'desc'"
                            @click="setDirection('desc')"
                        >
                            {{ t('toolbar.order.desc') }}
                        </PxButton>
                    </div>
                </AssetFilterCard>
            </PxPopover>
            <!-- 更多入口紧跟筛选按钮右侧：导入与导出都收在菜单里。 -->
            <slot name="more" />
        </template>

        <template #right>
            <AssetViewSwitch v-model="layout" class="toolbar__views" size="md" />
        </template>
    </PxToolbar>
</template>

<style scoped>
/* 图标按钮作为状态圆点的定位容器，按钮尺寸不受圆点影响。 */
.toolbar__filter-button {
    position: relative;
}

/* 筛选状态圆点：仅表示"有筛选生效"，绝对定位且不参与布局测量。 */
.toolbar__filter-dot {
    position: absolute;
    width: 6px;
    height: 6px;
    inset-block-start: 4px;
    inset-inline-end: 4px;
    border-radius: var(--px-radius-full);
    background: var(--px-color-brand);
    pointer-events: none;
}

.toolbar__views {
    flex: 0 0 auto;
}

/* 插槽内容（排序与方向）沿用卡片的分组节奏；卡片外壳由 AssetFilterCard 负责。 */
.filter-card__row {
    display: flex;
    min-width: 0;
    flex-direction: column;
    gap: var(--px-space-4);
}

.filter-card__row--inline {
    flex-direction: row;
    align-items: center;
    gap: var(--px-space-8);
}

.filter-card__label {
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-tight);
}

/* 卡片宽度由浮层容器限定，控件填满整行便于点击。 */
.filter-card .px-select {
    width: 100%;
}

/* 方向做成二选一分段：选中项用品牌色文字与浅底色，取消投影。 */
.filter-card__order {
    display: flex;
    gap: var(--px-space-4);
}

.filter-card__order-item {
    min-width: 0;
    flex: 1 1 0;
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-8);
    background: transparent;
    box-shadow: none;
    color: var(--px-color-text-2);
}

.filter-card__order-item:hover {
    background: var(--px-color-bg-2);
    color: var(--px-color-text-1);
}

.filter-card__order-item--active,
.filter-card__order-item--active:hover {
    background: var(--px-color-bg-2);
    color: var(--px-color-brand);
}
</style>
