<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import PxFeedState from '../../design-system/components/PxFeedState.vue'
import PxFeedTail from '../../design-system/components/PxFeedTail.vue'
import PxIcon from '../../design-system/components/PxIcon.vue'
import PxLoadBar from '../../design-system/components/PxLoadBar.vue'
import type { PxMenuItem } from '../../design-system/components/types.ts'
import type { AssetSummary } from '../../contracts'
import type { AssetLayout } from '../../util/asset-layout'
import type { AssetListColumn } from '../../util/asset-grid/list-columns'
import AssetCollection from '../../components/asset-view/AssetCollection.vue'
import PxContextMenu from '../../components/PxContextMenu.vue'
import { t } from '../../util/i18n'
import PixivWorkCard from './PixivWorkCard.vue'
import PixivRemoteThumb from './PixivRemoteThumb.vue'
import { cardAsAsset, emptyPixivCard, type PixivCardItem } from './pixiv-card'

/** 列表模式列定义：与相册列表共用同一套表头、行与选择逻辑。 */
const pixivListColumns: AssetListColumn[] = [
    { key: 'select', labelKey: '', role: 'select', width: 36 },
    { key: 'thumb', labelKey: '', role: 'thumb', width: 40 },
    { key: 'title', labelKey: 'pixiv.sort.title', role: 'name', minWidth: 160 },
    { key: 'author', labelKey: 'pixiv.filter.authors', role: 'text', width: 120, dropOrder: 2 },
    {
        key: 'pages',
        labelKey: 'pixiv.detail.pageCount',
        role: 'text',
        width: 72,
        align: 'end',
        dropOrder: 3,
    },
    {
        key: 'bookmark',
        labelKey: 'list.header.favorite',
        role: 'icon',
        width: 40,
        align: 'center',
        dropOrder: 4,
    },
]

/**
 * Pixiv 列表视图。
 *
 * 直接复用相册的 `AssetCollection`：虚拟滚动、框选、滚动条与布局几何都由它提供，
 * 这里只负责把卡片映射成资产模型、把相册事件翻译回 Pixiv 的作品事件。
 */
const props = withDefaults(
    defineProps<{
        /** 卡片数据 */
        items: PixivCardItem[]
        /** 当前布局 */
        layout: AssetLayout
        /** 是否显示多选 */
        selectable?: boolean
        /** 已选中的作品号 */
        selectedIds?: string[]
        /** 是否显示快捷收藏/下载 */
        quickActions?: boolean
        /** 快捷动作是否提供下载 */
        canDownload?: boolean
        /** 右键菜单是否提供收藏动作 */
        canBookmark?: boolean
        /** 首屏加载中 */
        loading: boolean
        /** 失败文案 */
        error: string | null
        /** 追加页加载中 */
        loadingMore: boolean
        /** 还有下一页 */
        hasMore: boolean
        /** 是否有请求在途（顶部进度条） */
        busy: boolean
        /** 顶部进度条文案 */
        progressLabel: string
        /** 空态图标 */
        emptyIcon?: 'picture' | 'search' | 'star' | 'tag' | 'folder' | 'models' | 'tasks' | 'trash'
        /** 空态主文案 */
        emptyDescription: string
        /** 空态副文案 */
        emptyHint?: string
        /** 加载中文案 */
        loadingText: string
        /** 错误标题 */
        errorTitle: string
        /** 重试文案 */
        retryText: string
        /** 追加中文案 */
        loadingMoreText?: string
        /** 到底文案 */
        endText: string
        /** 自增即把列表滚回顶部（换排序/筛选后） */
        resetToken?: number
        /** 完整总数；省略时按已加载数量计算 */
        total?: number
        /** 当前窗口在完整列表中的起始下标 */
        startIndex?: number
    }>(),
    {
        selectable: false,
        selectedIds: () => [],
        quickActions: false,
        canDownload: true,
        canBookmark: true,
        emptyIcon: 'picture',
        emptyHint: '',
        loadingMoreText: '',
        resetToken: 0,
        total: undefined,
        startIndex: 0,
    },
)

/** 组件事件。 */
const emit = defineEmits<{
    /** 打开作品 */
    open: [item: PixivCardItem]
    /** 切换选中 */
    'toggle-select': [item: PixivCardItem, shiftKey: boolean]
    /** 快捷收藏 */
    bookmark: [item: PixivCardItem]
    /** 快捷下载 */
    download: [item: PixivCardItem]
    /** 追加下一页 */
    'load-more': []
    /** 重试首屏 */
    retry: []
    /** 重试失败的追加页 */
    'retry-more': []
    /** Ctrl+A：全选已加载 */
    'select-all': []
    /** 列表失败：错误由空变非空时触发 */
    error: [message: string]
    /** 列表从失败中恢复 */
    recovered: []
    /** 滚动条跳转到完整列表的某个下标 */
    seek: [index: number]
    /** 列表选择集变化（共用表头与行后由 AssetCollection 上报） */
    'selection-change': [ids: string[]]
}>()

/** 相册集合实例。 */
const collection = ref<InstanceType<typeof AssetCollection> | null>(null)

/** 映射后的资产模型：只用于几何与虚拟窗口。 */
const assets = computed(() => props.items.map(cardAsAsset))

/** 作品号到原始卡片的索引。 */
const cardIndex = computed(() => new Map(props.items.map((item) => [item.illustId, item])))

/**
 * 读取作品号对应的原始卡片。
 *
 * 虚拟画布可能在列表清空或补页竞态时请求已经下架的下标，
 * 找不到时返回空卡片，渲染成占位而不是崩溃。
 *
 * @param id 作品号
 * @returns 原始卡片；列表里没有该行时为空卡片
 */
function cardOf(id: string): PixivCardItem {
    return cardIndex.value.get(id) ?? emptyPixivCard(id)
}

/** 首屏三态是否成立。 */
const firstLoadError = computed<string | null>(() =>
    props.items.length === 0 ? props.error : null,
)

// 换排序/筛选后回到顶部：滚动节点在集合内部，这里转发令牌。
watch(
    () => props.resetToken,
    () => {
        collection.value?.scrollToTop()
    },
)

// 失败与恢复各通知一次：面板只转发，页面据此统计在线连续失败并决定是否回落本地。
watch(
    () => props.error,
    (next, previous) => {
        if (next !== null && previous === null) {
            emit('error', next)
            return
        }
        if (next === null && previous !== null) {
            emit('recovered')
        }
    },
)

/**
 * 点击卡片：按映射后的下标回读原始作品。
 *
 * @param index 列表下标
 * @returns 无
 */
function onOpen(index: number): void {
    const item = props.items[index]
    if (item) {
        emit('open', item)
    }
}

/**
 * 转发勾选事件并保留 Shift 状态。
 *
 * @param item 卡片
 * @param shiftKey 是否按住 Shift
 * @returns 无
 */
function onToggleSelect(item: PixivCardItem, shiftKey: boolean): void {
    emit('toggle-select', item, shiftKey)
}

/** 右键菜单状态：卡片与视口坐标。 */
const contextMenu = ref<{ card: PixivCardItem; x: number; y: number } | null>(null)

/** 右键菜单项：打开、收藏/取消收藏、下载；按当前场景决定是否可用。 */
const contextMenuItems = computed<PxMenuItem[]>(() => {
    const menu = contextMenu.value
    if (!menu) {
        return []
    }
    const items: PxMenuItem[] = [{ key: 'open', label: t('menu.open') }]
    if (props.canBookmark) {
        items.push({
            key: 'bookmark',
            label: menu.card.bookmarked ? t('pixiv.bulk.unbookmark') : t('pixiv.bulk.bookmark'),
        })
    }
    if (props.canDownload) {
        items.push({ key: 'download', label: t('pixiv.bulk.downloadOne') })
    }
    return items
})

/**
 * 打开某张卡片的右键菜单。
 *
 * @param card 卡片
 * @param x 视口横坐标
 * @param y 视口纵坐标
 * @returns 无
 */
function openCardMenu(card: PixivCardItem, x: number, y: number): void {
    contextMenu.value = { card, x, y }
}

/**
 * 卡片行右键：直接使用指针坐标。
 *
 * @param event 鼠标事件
 * @param card 卡片
 * @returns 无
 */
function onCardContextMenu(event: MouseEvent, card: PixivCardItem): void {
    openCardMenu(card, event.clientX, event.clientY)
}

/**
 * 列表行右键：AssetCollection 只回传资产模型与坐标，这里换回原始卡片。
 *
 * @param payload 资产与坐标
 * @returns 无
 */
function onRowContextMenu(payload: { asset: AssetSummary; x: number; y: number }): void {
    openCardMenu(cardOf(payload.asset.id), payload.x, payload.y)
}

/**
 * 执行右键菜单动作。
 *
 * @param key 菜单项键
 * @returns 无
 */
function onContextMenuSelect(key: string): void {
    const menu = contextMenu.value
    contextMenu.value = null
    if (!menu) {
        return
    }
    if (key === 'open') {
        emit('open', menu.card)
        return
    }
    if (key === 'bookmark') {
        emit('bookmark', menu.card)
        return
    }
    if (key === 'download') {
        emit('download', menu.card)
    }
}
</script>

<template>
    <section class="pixiv-grid-view">
        <slot name="toolbar" />
        <slot name="bulk" />
        <!-- 已有数据时失败只提示，不换掉整屏列表。 -->
        <p v-if="props.error && props.items.length > 0" class="pixiv-grid-view__alert" role="alert">
            {{ props.error }}
        </p>

        <div v-if="props.items.length === 0" class="pixiv-grid-view__state">
            <PxFeedState
                :loading="props.loading && !props.error"
                :error="firstLoadError"
                :empty="!props.loading && !props.error"
                :icon="props.emptyIcon"
                :loading-text="props.loadingText"
                :error-title="props.errorTitle"
                :retry-text="props.retryText"
                :empty-description="props.emptyDescription"
                :empty-hint="props.emptyHint"
                @retry="emit('retry')"
            >
                <template #empty-actions>
                    <slot name="empty-actions" />
                </template>
            </PxFeedState>
        </div>

        <AssetCollection
            v-else
            ref="collection"
            class="pixiv-grid-view__grid"
            :items="assets"
            :layout="props.layout"
            :loading-more="props.loadingMore"
            :has-more="props.hasMore"
            :total="props.total"
            :start-index="props.startIndex"
            :selected-ids="props.selectedIds"
            :selection-enabled="props.layout === 'list' && props.selectable"
            :show-header="props.layout === 'list' && props.selectable"
            :list-columns="pixivListColumns"
            @open="onOpen"
            @selection-change="emit('selection-change', $event)"
            @context-menu="onRowContextMenu"
            @load-more="emit('load-more')"
            @seek="emit('seek', $event)"
        >
            <template #toolbar>
                <PxLoadBar
                    :active="props.busy"
                    :failed="props.error !== null"
                    :label="props.progressLabel"
                />
            </template>
            <template #tile="{ item, compact }">
                <PixivWorkCard
                    v-if="props.layout !== 'list'"
                    :item="cardOf(item.id)"
                    :layout="props.layout"
                    :tile-only="props.layout === 'grid'"
                    :compact="compact"
                    :selectable="props.selectable"
                    :selected="props.selectedIds.includes(item.id)"
                    :quick-actions="props.quickActions"
                    :can-download="props.canDownload"
                    @select="emit('open', $event)"
                    @toggle-select="onToggleSelect"
                    @bookmark="emit('bookmark', $event)"
                    @download="emit('download', $event)"
                    @context-menu="onCardContextMenu"
                />
            </template>
            <!-- 列表行由 AssetCollection 的共享行渲染，这里只提供单元格内容。 -->
            <template #list-cell="{ column, item }">
                <PixivRemoteThumb
                    v-if="column.role === 'thumb'"
                    :local-url="cardOf(item.id).coverUrl"
                    :remote-url="cardOf(item.id).remoteUrl"
                    :label="t('pixiv.card.notDownloaded')"
                    usage="thumb"
                    :retry-label="t('pixiv.thumb.retry')"
                />
                <template v-else-if="column.key === 'title'">
                    {{ cardOf(item.id).title }}
                </template>
                <template v-else-if="column.key === 'author'">
                    {{ cardOf(item.id).userName }}
                </template>
                <template v-else-if="column.key === 'pages'">
                    {{
                        t('pixiv.card.pages', {
                            count: cardOf(item.id).pageCount,
                        })
                    }}
                </template>
                <template v-else-if="column.key === 'bookmark'">
                    <PxIcon v-if="cardOf(item.id).bookmarked" name="star-filled" :size="12" />
                </template>
            </template>
            <template #footer>
                <PxFeedTail
                    :has-items="props.items.length > 0"
                    :error="props.error"
                    :loading-more="props.loadingMore"
                    :has-more="props.hasMore"
                    :retry-text="props.retryText"
                    :loading-text="props.loadingMoreText"
                    :end-text="props.endText"
                    @retry="emit('retry-more')"
                />
            </template>
        </AssetCollection>

        <PxContextMenu
            :open="contextMenu !== null"
            :x="contextMenu?.x ?? 0"
            :y="contextMenu?.y ?? 0"
            :items="contextMenuItems"
            @select="onContextMenuSelect"
            @close="contextMenu = null"
        />
    </section>
</template>

<style scoped>
.pixiv-grid-view {
    display: flex;
    flex: 1;
    min-width: 0;
    min-height: 0;
    flex-direction: column;
    gap: var(--px-space-8);
}

.pixiv-grid-view__alert {
    margin: 0;
    padding: var(--px-space-8) var(--px-space-12);
    border-radius: var(--px-radius-8);
    background: color-mix(in srgb, var(--px-color-danger) 10%, transparent);
    color: var(--px-color-danger-fg);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

.pixiv-grid-view__state {
    display: flex;
    flex: 1;
    min-height: 0;
    align-items: center;
    justify-content: center;
}

.pixiv-grid-view__grid {
    flex: 1;
    min-height: 0;
}

/* 复用相册的画布后，Pixiv 卡片只负责填满宿主瓦片。 */
.pixiv-grid-view__grid .work-card {
    height: 100%;
}

/* 列表行标题的单行省略由共享行的 .asset-tile__cell 负责，这里不再穿透改样式。 */
</style>
