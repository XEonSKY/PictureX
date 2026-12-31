<script setup lang="ts">
import { APP_EVENTS, appEventDetail } from '../../util/app-events'
import {
    computed,
    nextTick,
    onActivated,
    onBeforeUnmount,
    onDeactivated,
    onMounted,
    ref,
    watch,
} from 'vue'
import type { AssetPage, AssetSummary } from '../../contracts'
import PxButton from '../../design-system/components/PxButton.vue'
import PxDialog from '../../design-system/components/PxDialog.vue'
import PxEmpty from '../../design-system/components/PxEmpty.vue'
import PxIcon from '../../design-system/components/PxIcon.vue'
import PxIconButton from '../../design-system/components/PxIconButton.vue'
import PxLoadBar from '../../design-system/components/PxLoadBar.vue'
import PxPageHeader from '../../design-system/components/PxPageHeader.vue'
import PxPopover from '../../design-system/components/PxPopover.vue'
import PxStatePanel from '../../design-system/components/PxStatePanel.vue'
import PxTabs from '../../design-system/components/PxTabs.vue'
import PxTag from '../../design-system/components/PxTag.vue'
import PxToolbar from '../../design-system/components/PxToolbar.vue'
import type { PxTabItem } from '../../design-system/components/types.ts'
import AssetBrowser from '../asset-view/AssetBrowser.vue'
import AssetViewSwitch from '../AssetViewSwitch.vue'
import BatchActionBar from '../BatchActionBar.vue'
import BatchRenameDialog from '../BatchRenameDialog.vue'
import BatchTagDialog from '../BatchTagDialog.vue'
import AssetFilterCard from '../AssetFilterCard.vue'
import GlobalTagsPanel from '../GlobalTagsPanel.vue'
import PxContextMenu from '../PxContextMenu.vue'
import ViewerOverlay from '../viewer/ViewerOverlay.vue'
import { useAssetPages, type AssetLayout } from '../../util/asset-layout'
import { useLibraryFilters } from '../../util/home/use-library-filters'
import { useLibraryBatch } from '../../util/home/use-library-batch'
import { useLibraryAssetActions } from '../../util/home/use-library-asset-actions'
import {
    isSameLoad,
    libraryFilterKey,
    mergeAssetPage,
    reconcileTotal,
    replaceAssetPage,
} from '../../util/library-feed'
import { groupPixivAssets } from '../../pixiv/module'
import { matchesGlobalShortcut } from '../../util/keybindings'
import { registerKeymapScope } from '../../util/keymap-scope'
import { createResource, invalidateResource } from '../../util/resource'
import { usePreferences } from '../../util/preferences'

import { listLibraryAssets } from '../../util/engine'
import { t } from '../../util/i18n'
import { describeIpcError } from '../../util/ipc-error'

/** Component props. */
const props = defineProps<{
    /** Engine ready. */
    ready: boolean
    /** 全局散装媒体逻辑相册 ID；用于区分只从列表移除的散图。 */
    looseAlbumId?: number
}>()

/** 组件事件：返回相册列表。 */
const emit = defineEmits<{
    /** 返回上一级（相册列表） */
    back: []
}>()

/** Library tab: assets or global tags. */
const tab = ref<'assets' | 'tags'>('assets')

/** 页签名与文案；与图库页共用的胶囊页签。 */
const libraryTabs = computed<PxTabItem[]>(() => [
    { value: 'assets', label: t('tab.assets'), icon: 'picture' },
    { value: 'tags', label: t('tab.tags'), icon: 'tag' },
])
const items = ref<AssetSummary[]>([])
const nextCursor = ref<string | null>(null)
/** 当前过滤条件下的资产总数，用于虚拟滚动条。 */
const total = ref<number | null>(null)
/**
 * 图库里同一作品的多页合并成一张卡片。
 *
 * 只在完整列表加载完后合并：否则每追加一页都要重扫此前全部已加载项（O(n²)），
 * 且窗口内合并比例变化会让虚拟列表下标与总数错位。
 */
const mergedItems = computed(() =>
    total.value !== null && items.value.length >= total.value
        ? groupPixivAssets(items.value)
        : items.value,
)
const {
    search,
    favoriteOnly,
    tagIds,
    tagNames,
    filter: libraryFilter,
    submitSearch,
    filterByTag,
    clearTagFilter,
    removeTagFilter,
    reset: resetLibraryFilters,
    dispose: disposeLibraryFilters,
} = useLibraryFilters({
    onChange: () => {
        // 切筛选时清空游标与总数，避免旧条件的续页混进新条件的第一页。
        total.value = null
        nextCursor.value = null
        void load()
    },
    onSwitchToAssets: () => {
        tab.value = 'assets'
    },
    onCloseViewer: () => {
        viewerIndex.value = null
    },
})
/** 标签页签的标签总数，用于页头副标题。 */
const tagTotal = ref<number | null>(null)
const loading = ref(false)
const loadingMore = ref(false)
const error = ref<string | null>(null)
const viewerIndex = ref<number | null>(null)
const loaded = ref(false)
/** 资产页面容器：包住矩阵 / 瀑布流 / 列表三个页面，切换时用来查滚动容器。 */
const assetAreaRef = ref<HTMLElement | null>(null)
/** 当前页面与三个页面各自的滚动记忆；当前页面跨页面共享并持久化。 */
const {
    layout: assetLayout,
    entering: pageEntering,
    switchPage,
} = useAssetPages(() => assetAreaRef.value)

/**
 * 切换资产页面。
 *
 * 先记录当前页面的滚动位置，切过去后按目标页面的记录恢复，并播放内容区入场动画。
 *
 * @param next 目标页面
 * @returns 无
 */
function onPageChange(next: AssetLayout): void {
    void switchPage(next)
}

/** 空图库没有导入入口：引导去相册页，导入在那里发起。 */
function goToAlbums(): void {
    emit('back')
}
const { confirmBeforeDelete, keybindings } = usePreferences()
/** 自增即请求筛选卡聚焦关键词输入框。 */
const filterFocusRequest = ref(0)
/** 媒体筛选卡片是否展开。 */
const filterOpen = ref(false)
/** 全局缩略图修订号：只在整册重建、系统唤醒等全局失效时递增。 */
const thumbRevision = ref(0)
/** 唤醒后的重载标记：只刷新同一个列表，不把页面切回第一页。 */
let resumeRefreshPending = false
/** 键位作用域的释放函数；页面失活时解绑。 */
let unregisterKeymap: (() => void) | null = null

/** 全局缩略图修订号之前的批量状态见 useLibraryBatch。 */

/** 单次分页请求的超时兜底；超时后解除加载态并允许重试，避免停在骨架屏。 */
const LOAD_TIMEOUT_MS = 120000

/** 加载请求序号：快速切换筛选条件时只保留最后一次结果。 */
let loadRequestId = 0
/** 最近一次加载所用的筛选 key 与游标，用于丢弃已失效的续页。 */
let lastFilterKey = ''
let lastCursor: string | null = null

/**
 * 给请求套上超时兜底。
 *
 * 引擎不回包（进程重启、连接断链）时不会 reject，页面会一直停在加载态；
 * 这里到点主动失败，把控制权还给重试入口。
 *
 * @param task 进行中的请求
 * @returns 请求结果
 * @throws {Error} 超时或请求本身失败时抛出
 */
async function withTimeout<T>(task: Promise<T>): Promise<T> {
    let timer: number | undefined
    try {
        return await Promise.race([
            task,
            new Promise<never>((_, reject) => {
                timer = window.setTimeout(
                    () => reject(new Error(t('library.loadTimeout'))),
                    LOAD_TIMEOUT_MS,
                )
            }),
        ])
    } finally {
        if (timer !== undefined) {
            window.clearTimeout(timer)
        }
    }
}

/** 图库第一页的取数结果；保留原始异常，错误文案与直接请求时一致。 */
type LibraryFirstPage =
    | { readonly ok: true; readonly page: AssetPage }
    | { readonly ok: false; readonly caught: unknown }

/** 图库第一页缓存；每次重新取第一页前显式失效，追加页仍单独请求。 */
const libraryFirstPage = createResource<LibraryFirstPage>('library.assets.firstPage', async () => {
    try {
        return {
            ok: true,
            page: await withTimeout(listLibraryAssets(libraryFilter.value)),
        }
    } catch (caught) {
        return { ok: false, caught }
    }
})

/**
 * 通过缓存资源读取第一页，并把资源吞掉的异常原样还给调用方。
 *
 * @returns 第一页数据
 * @throws {unknown} 请求本身失败或超时时的原始异常
 */
async function fetchFirstPage(): Promise<AssetPage> {
    const result = await libraryFirstPage.ensure()
    if (result === null) {
        throw new Error(t('common.error'))
    }
    if (!result.ok) {
        throw result.caught
    }
    return result.page
}

/**
 * 分页加载图库资产。
 *
 * 三种筛选（关键词、仅收藏、标签）先归一化再请求；请求发出时记下筛选 key 与游标，
 * 回来时若条件已变或游标已被重置就整包丢弃，不再写回列表——
 * 这样快速输入、连续切换标签都不会把过期结果盖在新结果上。
 *
 * 追加页按资产 ID 去重（相邻页在排序值相同时会重叠）；刷新页复用旧对象，
 * 避免整屏缩略图重新解码。
 *
 * @param append 是否追加下一页
 * @returns 无
 */
async function load(append = false): Promise<void> {
    if (append) {
        if (!nextCursor.value || loadingMore.value || loading.value) {
            return
        }
        loadingMore.value = true
    } else {
        loading.value = true
        error.value = null
        // 重新取第一页等价于让缓存失效，下一次 ensure 必然发射新请求。
        invalidateResource('library.assets.firstPage')
    }
    const filter = libraryFilter.value
    const requestKey = libraryFilterKey(filter)
    const requestCursor = append ? nextCursor.value : null
    const requestId = ++loadRequestId
    lastFilterKey = requestKey
    lastCursor = requestCursor
    try {
        const page = append
            ? await withTimeout(
                  listLibraryAssets({
                      ...(requestCursor ? { cursor: requestCursor } : {}),
                      ...(filter.favorite ? { favorite: true } : {}),
                      ...(filter.search ? { search: filter.search } : {}),
                      ...(filter.tagIds.length > 0 ? { tagIds: filter.tagIds } : {}),
                  }),
              )
            : await fetchFirstPage()
        if (
            requestId !== loadRequestId ||
            !isSameLoad(requestKey, requestCursor, lastFilterKey, lastCursor)
        ) {
            return
        }
        items.value = append
            ? mergeAssetPage(items.value, page.items)
            : replaceAssetPage(items.value, page.items)
        nextCursor.value = page.nextCursor
        total.value = reconcileTotal(page, items.value.length, total.value)
        loaded.value = true
    } catch (caught) {
        if (requestId === loadRequestId) {
            error.value = describeIpcError(caught, t('common.error'))
        }
    } finally {
        if (requestId === loadRequestId) {
            loading.value = false
            loadingMore.value = false
            // 进行中收到唤醒通知时，等本次请求落地后再补一次静默刷新。
            if (resumeRefreshPending && !append) {
                resumeRefreshPending = false
                if (items.value.length > 0) {
                    thumbRevision.value += 1
                    void load()
                }
            }
        }
    }
}

/**
 * Reload the first page.
 *
 * @returns Nothing
 */
function refresh(): void {
    // 手动刷新重取第一页，旧游标作废，避免与新结果拼接。
    nextCursor.value = null
    void load()
}

/**
 * Load the next page.
 *
 * @returns Nothing
 */
function loadMore(): void {
    void load(true)
}

/** 批量选择与批量动作。 */
const {
    selectMode,
    selectedIds,
    batchBusy,
    batchError,
    batchRenameOpen,
    batchTagOpen,
    batchTagMode,
    selectedCount,
    crossAlbum,
    singleAlbumId,
    singleAlbumSeqs,
    openBatchTag,
    clearSelection,
    onSelectionChange,
    onSelectAll,
    onBatchAction,
    onBatchTagged,
    onBatchRenamed,
} = useLibraryBatch({ items, mergedItems, reload: load })

/** 资产收藏、删除与右键菜单。 */
const {
    actionError,
    contextMenu,
    deleteTarget,
    deleting,
    menuItems,
    openAssetMenu,
    handleMenuSelect,
    toggleFavorite,
    removeItem,
    requestDelete,
    confirmDelete,
} = useLibraryAssetActions({
    items,
    viewerIndex,
    confirmBeforeDelete,
    isListOnlyRemove: (asset) =>
        props.looseAlbumId !== undefined && asset.albumId === props.looseAlbumId,
    openViewer,
})

/** 待删除资产是否属于散图列表：只用列表移除语义的确认文案。 */
const deleteTargetIsListOnly = computed<boolean>(
    () =>
        deleteTarget.value !== null &&
        props.looseAlbumId !== undefined &&
        deleteTarget.value.albumId === props.looseAlbumId,
)

/**
 * 接收查看器双击标签的筛选意图：关闭查看器并应用标签筛选。
 *
 * @param event 自定义事件，detail 携带相册与标签信息
 * @returns 无
 */
function onFilterTag(event: Event): void {
    const detail = appEventDetail<'px:filter-tag'>(event)
    if (!detail || !detail.tagId) {
        return
    }
    filterByTag(detail.tagId, detail.tagName)
}

/**
 * Open the viewer at a given index.
 *
 * @param index Asset index
 * @returns Nothing
 */
function openViewer(index: number): void {
    viewerIndex.value = index
}

/**
 * 从合并卡片打开原始资产队列。
 *
 * @param index 合并列表下标
 * @returns 无
 */
function openMergedViewer(index: number): void {
    const target = mergedItems.value[index]
    if (!target) {
        return
    }
    const sourceIndex = items.value.findIndex((asset) => asset.id === target.id)
    if (sourceIndex >= 0) {
        openViewer(sourceIndex)
    }
}

/**
 * Focus the search input with Ctrl+F.
 *
 * @param event 键盘事件
 * @returns 是否消费了本次按键
 */
function onKeydown(event: KeyboardEvent): boolean {
    if (!matchesGlobalShortcut(event, 'global.focusSearch', keybindings.value.overrides)) {
        return false
    }
    event.preventDefault()
    filterOpen.value = true
    void nextTick(() => {
        filterFocusRequest.value += 1
    })
    return true
}

/**
 * 系统唤醒或解锁后同步列表。
 *
 * 屏幕上已有内容时按当前条件静默重载第一页，并递增缩略图修订号让图片重新解码；
 * 还在加载或列表为空时不动，避免与进行中的请求抢结果。
 *
 * @returns 无
 */
function onResume(): void {
    thumbRevision.value += 1
    if (loading.value) {
        resumeRefreshPending = true
        return
    }
    if (!loaded.value || items.value.length === 0) {
        return
    }
    resumeRefreshPending = false
    nextCursor.value = null
    void load()
}

/**
 * 绑定页面级全局监听。
 *
 * 页面被 KeepAlive 缓存后不会卸载，切走时必须解绑，避免隐藏页继续抢快捷键。
 *
 * @returns 无
 */
function bindWindowListeners(): void {
    // 首次挂载与再次激活都会调用：先释放旧作用域，避免重复入栈。
    unregisterKeymap?.()
    unregisterKeymap = registerKeymapScope(onKeydown)
    window.addEventListener(APP_EVENTS.filterTag, onFilterTag)
    window.addEventListener(APP_EVENTS.resume, onResume)
}

/**
 * 解绑页面级全局监听。
 *
 * @returns 无
 */
function unbindWindowListeners(): void {
    unregisterKeymap?.()
    unregisterKeymap = null
    window.removeEventListener(APP_EVENTS.filterTag, onFilterTag)
    window.removeEventListener(APP_EVENTS.resume, onResume)
}

onMounted(bindWindowListeners)

onActivated(bindWindowListeners)

onDeactivated(() => {
    unbindWindowListeners()
    // 缓存页不保留查看器、右键菜单与批量条状态，切回来从列表开始。
    viewerIndex.value = null
    contextMenu.value = null
    selectMode.value = false
    clearSelection()
})

watch(
    () => props.ready,
    (ready) => {
        if (ready && !loaded.value && !loading.value) {
            void load()
        }
    },
    { immediate: true },
)

// 离开资产页签时收起多选，避免批量条残留在标签页上。
watch(tab, (value) => {
    if (value !== 'assets') {
        selectMode.value = false
        clearSelection()
    }
})

onBeforeUnmount(() => {
    disposeLibraryFilters()
    unbindWindowListeners()
})
</script>

<template>
    <section class="library" :class="`library--${tab}`">
        <PxPageHeader
            variant="fixed"
            size="compact"
            :wrap="tab === 'tags'"
            :title="t('library.title')"
        >
            <template #leading>
                <PxIconButton
                    class="library__back"
                    type="text"
                    :label="t('common.back')"
                    @click="emit('back')"
                >
                    <PxIcon name="chevron-left" :size="20" />
                </PxIconButton>
                <!-- 与相册页头同一枚封面占位，让全局图库看起来也是「一个相册」。 -->
                <span class="library__cover" aria-hidden="true">
                    <PxIcon name="picture" :size="20" />
                </span>
            </template>
            <template #subtitle>
                <template v-if="tab === 'assets'">
                    {{ t('library.subtitle', { count: total ?? items.length }) }}
                </template>
                <template v-else-if="tagTotal !== null">
                    {{ t('library.tagsSubtitle', { count: tagTotal }) }}
                </template>
            </template>
            <template #actions>
                <!-- 标签工具栏的 teleport 目标；必须常驻，随页签销毁会让 Teleport 卸载未挂载子节点时报错。 -->
                <!-- 标签页才有工具栏；媒体页隐藏后把宽度让给标题。 -->
                <div
                    v-show="tab === 'tags'"
                    id="library-tag-toolbar"
                    class="library__header-tools"
                />
                <PxToolbar v-if="tab === 'assets'" class="library__toolbar">
                    <PxPopover v-model:open="filterOpen" placement="bottomLeft">
                        <template #trigger>
                            <PxIconButton
                                class="library__filter"
                                :label="t('toolbar.filter')"
                                :aria-expanded="filterOpen"
                            >
                                <PxIcon name="filter" :size="16" />
                                <span
                                    v-if="favoriteOnly || tagIds.length > 0"
                                    class="library__filter-dot"
                                    aria-hidden="true"
                                />
                            </PxIconButton>
                        </template>
                        <AssetFilterCard
                            v-model:search="search"
                            v-model:tag-ids="tagIds"
                            v-model:favorite="favoriteOnly"
                            :search-label="t('library.search')"
                            :search-placeholder="t('library.searchPlaceholder')"
                            :tag-label="t('tab.tags')"
                            :tag-placeholder="t('tags.searchAdd')"
                            :favorite-label="t('library.favoriteOnly')"
                            :reset-label="t('toolbar.reset')"
                            :focus-request="filterFocusRequest"
                            class="library__filter-card"
                            @submit="submitSearch"
                            @reset="resetLibraryFilters"
                        />
                    </PxPopover>
                    <AssetViewSwitch
                        :model-value="assetLayout"
                        @update:model-value="onPageChange"
                    />
                    <PxIconButton :label="t('common.refresh')" :loading="loading" @click="refresh">
                        <PxIcon name="refresh" :size="16" />
                    </PxIconButton>
                </PxToolbar>
            </template>
        </PxPageHeader>

        <PxTabs
            v-model="tab"
            class="library__tabs"
            variant="pill"
            :items="libraryTabs"
            :label="t('library.title')"
        />

        <template v-if="tab === 'assets'">
            <!-- 标签筛选条：双击标签后出现，点 × 清除，与关键词、仅收藏叠加。 -->
            <div
                v-if="tagIds.length > 0"
                class="library__filter-bar"
                role="group"
                :aria-label="t('tags.filterLabel', { name: tagIds.length.toString() })"
            >
                <PxTag v-for="id in tagIds" :key="id" closable @close="removeTagFilter(id)">
                    {{ t('tags.filterLabel', { name: tagNames[id] ?? id }) }}
                </PxTag>
                <PxButton type="text" size="small" @click="clearTagFilter">
                    {{ t('toolbar.reset') }}
                </PxButton>
                <PxButton type="text" size="small" class="library__back-tags" @click="tab = 'tags'">
                    {{ t('library.backToTags') }}
                </PxButton>
            </div>
            <div v-if="actionError" class="library__notice" role="status">
                <span class="library__notice-text">{{ actionError }}</span>
                <PxIconButton :label="t('common.close')" @click="actionError = null">
                    <PxIcon name="close" :size="14" />
                </PxIconButton>
            </div>
            <!-- 已有内容时加载失败：保留列表，就地给出重试出口，不把整页换成错误态。 -->
            <div v-else-if="error" class="library__notice" role="status" aria-live="polite">
                <span class="library__notice-text">{{ error }}</span>
                <PxButton type="text" size="small" @click="refresh">
                    {{ t('common.retry') }}
                </PxButton>
            </div>
            <!-- 已有内容时刷新不再整页替换，只在顶部显示细进度条。 -->
            <PxLoadBar
                v-if="items.length > 0"
                :active="loading || loadingMore"
                :failed="error !== null"
                :label="t('common.loading')"
            />
            <PxStatePanel
                v-if="error && items.length === 0"
                :retry-text="t('common.retry')"
                tone="error"
                :title="t('common.error')"
                :message="error"
                @retry="refresh"
            />
            <PxStatePanel
                v-else-if="loading && items.length === 0"
                tone="grid"
                :title="t('common.loading')"
            />
            <div v-else-if="items.length === 0" class="px-empty-fill">
                <PxEmpty
                    icon="picture"
                    :description="t('library.empty')"
                    :hint="t('library.emptyHint')"
                >
                    <PxButton size="small" @click="goToAlbums">
                        {{ t('library.goAlbums') }}
                    </PxButton>
                </PxEmpty>
            </div>
            <!-- 三个页面共用一块内容区：切换只换当前页，滚动位置各自记忆。 -->
            <div
                v-else
                ref="assetAreaRef"
                class="asset-page"
                :class="{ 'asset-page--enter': pageEntering }"
            >
                <AssetBrowser
                    :items="mergedItems"
                    :layout="assetLayout"
                    :has-more="nextCursor !== null"
                    :loading-more="loadingMore"
                    :thumb-revision="thumbRevision"
                    :total="total ?? undefined"
                    :selected-ids="selectedIds"
                    @open="openMergedViewer"
                    @favorite="toggleFavorite"
                    @remove="requestDelete"
                    @selection-change="onSelectionChange"
                    @context-menu="openAssetMenu"
                    @load-more="loadMore"
                />
            </div>
        </template>

        <GlobalTagsPanel
            v-else
            @filter="filterByTag($event.id, $event.name)"
            @total="tagTotal = $event"
        />

        <!-- 跨相册场景只传数量与回调：提交、分组与提示都在本页完成。 -->
        <BatchActionBar
            v-if="selectMode && tab === 'assets'"
            :count="selectedCount"
            :busy="batchBusy"
            :confirm-delete="confirmBeforeDelete || crossAlbum"
            :hint="crossAlbum ? t('library.batchHint') : null"
            :error-message="batchError"
            :allow-tag="singleAlbumId !== 0"
            :allow-rename="singleAlbumId !== 0"
            :selectable-count="mergedItems.length"
            @select-all="onSelectAll"
            @cleared="clearSelection"
            @action="onBatchAction"
            @rename="batchRenameOpen = true"
            @tag="openBatchTag"
        />

        <!-- 打标签与重命名弹窗是相册级的，仅在选中项同属一个相册时可用。 -->
        <BatchRenameDialog
            v-if="selectMode && singleAlbumId && selectedCount > 0"
            :open="batchRenameOpen"
            :album-id="singleAlbumId"
            :seqs="singleAlbumSeqs"
            @close="batchRenameOpen = false"
            @done="onBatchRenamed"
        />

        <BatchTagDialog
            v-if="selectMode && singleAlbumId && selectedCount > 0"
            :open="batchTagOpen"
            :mode="batchTagMode"
            :album-id="singleAlbumId"
            :seqs="singleAlbumSeqs"
            @close="batchTagOpen = false"
            @done="onBatchTagged"
        />

        <ViewerOverlay
            v-if="viewerIndex !== null"
            :items="items"
            :index="viewerIndex"
            @update:index="viewerIndex = $event"
            @close="viewerIndex = null"
            @request-more="loadMore()"
            @favorite="toggleFavorite"
            @remove="removeItem"
        />

        <PxContextMenu
            :open="contextMenu !== null"
            :x="contextMenu?.x ?? 0"
            :y="contextMenu?.y ?? 0"
            :items="menuItems"
            @select="handleMenuSelect"
            @close="contextMenu = null"
        />

        <PxDialog
            :open="deleteTarget !== null"
            :tone="viewerIndex !== null ? 'media' : 'default'"
            :title="deleteTargetIsListOnly ? t('asset.removeFromList') : t('asset.remove')"
            :ok-text="t('common.confirm')"
            :cancel-text="t('common.cancel')"
            :confirm-loading="deleting"
            @confirm="confirmDelete"
            @cancel="deleteTarget = null"
        >
            <p class="library__hint">
                {{
                    deleteTargetIsListOnly
                        ? t('assets.removeFromListConfirm')
                        : t('assets.deleteConfirm')
                }}
            </p>
        </PxDialog>
    </section>
</template>

<style scoped src="./global-album-panel.css"></style>
