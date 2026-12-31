<script setup lang="ts">
import { computed, defineAsyncComponent, ref, watch } from 'vue'
import PxButton from '../design-system/components/PxButton.vue'
import PxDropdown from '../design-system/components/PxDropdown.vue'
import PxEmpty from '../design-system/components/PxEmpty.vue'
import PxIcon from '../design-system/components/PxIcon.vue'
import PxIconButton from '../design-system/components/PxIconButton.vue'
import PxSegmented from '../design-system/components/PxSegmented.vue'
import PxStatePanel from '../design-system/components/PxStatePanel.vue'
import PxTag from '../design-system/components/PxTag.vue'
import type { PxMenuItem } from '../design-system/components/types.ts'
import AlbumGrid from '../components/AlbumGrid.vue'
import AssetTagEditor from '../components/AssetTagEditor.vue'
import AssetToolbar from '../components/AssetToolbar.vue'
import BatchActionBar from '../components/BatchActionBar.vue'
import BatchRenameDialog from '../components/BatchRenameDialog.vue'
import BatchTagDialog from '../components/BatchTagDialog.vue'
import GroupBoard from '../components/GroupBoard.vue'
import TrashToolbar from '../components/TrashToolbar.vue'
import ExportDialog from '../components/ExportDialog.vue'
import PxContextMenu from '../components/PxContextMenu.vue'
import AlbumAssetPanel from '../components/home/AlbumAssetPanel.vue'
import AlbumSettingsStack from '../components/home/AlbumSettingsStack.vue'
import AlbumTabNav from '../components/home/AlbumTabNav.vue'
import AlbumTagsPanel from '../components/home/AlbumTagsPanel.vue'
import GlobalAlbumPanel from '../components/home/GlobalAlbumPanel.vue'
import AlbumTrashPanel from '../components/home/AlbumTrashPanel.vue'
import AssetDeleteDialog from '../components/home/AssetDeleteDialog.vue'
import HomeAlbumDialogs from '../components/home/HomeAlbumDialogs.vue'
import HomeDiscover from '../components/home/HomeDiscover.vue'
import HomeHeader from '../components/home/HomeHeader.vue'
import type { AlbumTab } from '../components/home/types'
// 查看器只有打开图片/视频时才需要，异步加载避免进入首屏包。
const ViewerOverlay = defineAsyncComponent(() => import('../components/viewer/ViewerOverlay.vue'))
import { useHomeWorkspace } from '../util/home/use-home-workspace'
import { t } from '../util/i18n'
import { notifySuccess } from '../util/notify'

/** 相册内容页签，按固定顺序展示。 */
const albumTabs: readonly AlbumTab[] = [
    'assets',
    'favorites',
    'groups',
    'tags',
    'trash',
    'settings',
]

/** 组件属性。 */
const props = defineProps<{
    /** 引擎是否就绪 */
    ready: boolean
}>()

/** 组件事件。 */
const emit = defineEmits<{
    'import-started': []
}>()

/** 模板 ref：由组件持有并注入工作区，供快捷键聚焦与滚动复位使用。 */
const homeHeaderRef = ref<{ focusSearch: () => void } | null>(null)
const discoverRef = ref<{ refresh: () => void } | null>(null)
const toolbarRef = ref<{ focusSearch: () => void } | null>(null)
const groupBoardRef = ref<{ requestKeepBest: () => void } | null>(null)
/** 页头一键保留最佳按钮状态，由分组面板同步。 */
const groupKeepBestAvailable = ref(false)
const groupKeepBestRunning = ref(false)
/** 标签页编辑模式：由页头按钮控制，面板内不再重复放按钮。 */
const tagsEditMode = ref(false)
const assetAreaRef = ref<HTMLElement | null>(null)
const albumListRef = ref<HTMLElement | null>(null)

const {
    albums,
    albumCursor,
    albumsLoadingMore,
    albumQuery,
    coverRevision,
    albumDialogOpen,
    albumDialogMode,
    createMode,
    albumDialogAlbum,
    loadMoreAlbums,
    onAlbumSearch,
    onAlbumSortChange,
    openCreateAlbum,
    openRenameAlbum,
    openRemoveAlbum,
    isGlobalAlbum,
    activeAlbum,
    tab,
    groupMode,
    groupModeItems,
    groupModeValue,
    viewerIndex,
    trashViewerIndex,
    tagEditorSeq,
    thumbRevision,
    confirmBeforeDelete,
    filters,
    assets,
    favorites,
    assetCursor,
    favoritesCursor,
    mergedAssets,
    tagFilterNamesText,
    openMergedViewer,
    loadMoreAssets,
    loadMoreFavorites,
    applyFilters,
    onSearchQuery,
    filterByTag,
    clearTagFilter,
    removeTagFilter,
    trashAssets,
    trashCursor,
    trashTotal,
    loadMoreTrash,
    albumTags,
    albumTagsLoading,
    selectedIds,
    selectedSeqs,
    batchRenameOpen,
    batchTagOpen,
    batchTagMode,
    actionError,
    onGridSelection,
    openBatchRename,
    openBatchTag,
    deleteTarget,
    deleting,
    toggleFavorite,
    requestDelete,
    confirmDelete,
    restoreAssetFromTrash,
    restoreFromTrashViewer,
    contextMenu,
    menuItems,
    openAssetMenu,
    openAlbumMenu,
    handleMenuSelect,
    exportOpen,
    importDirect,
    assetDropActive,
    assetDropEnabled,
    assetDropText,
    onAssetDragEnter,
    onAssetDragOver,
    onAssetDragLeave,
    onAssetDrop,
    assetLayout,
    pageEntering,
    onPageChange,
    openAlbum,
    openRecentAsset,
    openLibrary,
    onAlbumImported,
    selectTab,
    goHome,
    retry,
    onAlbumRenamed,
    onAlbumCreated,
    onAlbumUpdated,
    onAlbumRemoved,
    onAssetTagsSaved,
    onGroupsChanged,
    openTagEditor,
    onSelectAll,
    onBatchCleared,
    onBatchRenamed,
    onBatchTagged,
    onBatchDone,
    onBatchFilled,
    onTrashPurged,
    openTrashViewer,
    loading,
    error,
    loadMoreError,
    loadingMore,
    displayAssetTotal,
    displayAssetStart,
    onGridSeek,
    onAlbumTagsChanged,
} = useHomeWorkspace({
    ready: () => props.ready,
    onImportStarted: () => emit('import-started'),
    homeHeaderRef,
    discoverRef,
    toolbarRef,
    assetAreaRef,
    albumListRef,
})

/**
 * 同步分组页箭头按钮状态。
 *
 * @param state 分组面板上报的可用与执行中状态
 * @returns 无
 */
function onGroupKeepBestState(state: { available: boolean; running: boolean }): void {
    groupKeepBestAvailable.value = state.available
    groupKeepBestRunning.value = state.running
}

// 切换页签或相册时退出标签编辑模式，避免下次进入仍停在编辑态。
watch([tab, () => activeAlbum.value?.id], () => {
    tagsEditMode.value = false
})

/** 相册媒体工具栏的「更多」菜单：导入（合并原导入按钮）与导出集中在此。 */
const albumMoreItems = computed<PxMenuItem[]>(() => [
    { key: 'import-folder', label: t('import.folder'), icon: 'folder' },
    { key: 'import-files', label: t('import.files'), icon: 'picture' },
    { key: 'more-sep', label: '', separator: true },
    {
        key: 'export',
        label: t('export.title'),
        icon: 'upload',
        disabled: (activeAlbum.value?.assetCount ?? 0) === 0,
    },
])

/**
 * 执行「更多」菜单选择。
 *
 * @param key 菜单项键名
 * @returns 无
 */
function onAlbumMoreSelect(key: string): void {
    if (key === 'import-folder') {
        void importDirect('folder')
        return
    }
    if (key === 'import-files') {
        void importDirect('files')
        return
    }
    if (key === 'export') {
        exportOpen.value = true
    }
}
</script>

<template>
    <section class="home">
        <HomeHeader
            v-if="!isGlobalAlbum"
            ref="homeHeaderRef"
            :active-album="activeAlbum"
            :tab="tab"
            :album-count="albums.length"
            :album-search="albumQuery.search"
            :album-sort="albumQuery.sort"
            :album-direction="albumQuery.direction"
            @home="goHome"
            @create="openCreateAlbum"
            @search="onAlbumSearch"
            @sort-change="onAlbumSortChange"
        >
            <template #album-switch>
                <PxSegmented
                    v-if="activeAlbum && tab === 'groups'"
                    v-model="groupModeValue"
                    class="home__group-switch"
                    :items="groupModeItems"
                    :label="t('groups.modeLabel')"
                />
            </template>
            <template #album-tools>
                <template v-if="activeAlbum">
                    <!-- 媒体与收藏共用同一套筛选、排序与布局切换，全部收在页头。 -->
                    <AssetToolbar
                        v-if="tab === 'assets' || tab === 'favorites'"
                        ref="toolbarRef"
                        v-model:search="filters.search"
                        v-model:tag-ids="filters.tagIds"
                        :layout="assetLayout"
                        :album-id="activeAlbum.id"
                        @change="applyFilters"
                        @search="onSearchQuery"
                        @update:layout="onPageChange"
                    >
                        <template #more>
                            <PxDropdown :items="albumMoreItems" @select="onAlbumMoreSelect">
                                <PxIconButton :label="t('common.more')" :tooltip="false">
                                    <PxIcon name="more" :size="16" />
                                </PxIconButton>
                            </PxDropdown>
                        </template>
                    </AssetToolbar>
                    <!-- 分组页：一键保留最佳（操作依赖分组数据，按钮在页头统一呈现）。 -->
                    <PxButton
                        v-else-if="tab === 'groups'"
                        :loading="groupKeepBestRunning"
                        :disabled="!groupKeepBestAvailable"
                        :title="t('groups.keepBestHint')"
                        @click="groupBoardRef?.requestKeepBest()"
                    >
                        {{ t('groups.keepBest') }}
                    </PxButton>
                    <!-- 标签页：进入/退出编辑模式。 -->
                    <PxButton
                        v-else-if="tab === 'tags' && albumTags.length > 0"
                        @click="tagsEditMode = !tagsEditMode"
                    >
                        {{ tagsEditMode ? t('tags.albumDone') : t('tags.albumEdit') }}
                    </PxButton>
                    <!-- 回收站：清理动作在页头，内容区只留列表。 -->
                    <TrashToolbar
                        v-else-if="tab === 'trash'"
                        :album-id="activeAlbum.id"
                        :selected-seqs="selectedSeqs"
                        :item-count="trashAssets.length"
                        @purged="onTrashPurged"
                    />
                </template>
            </template>
        </HomeHeader>

        <AlbumTabNav
            v-if="activeAlbum && !isGlobalAlbum"
            :tabs="albumTabs"
            :active="tab"
            @select="selectTab"
        />

        <!-- 标签筛选条：多选标签逐个列出，点 × 只移除该标签，整条可一次清空。 -->
        <div
            v-if="
                activeAlbum &&
                !isGlobalAlbum &&
                (tab === 'assets' || tab === 'favorites') &&
                filters.tagIds.length > 0
            "
            class="home__filter-bar"
            role="group"
            :aria-label="t('tags.filterLabel', { name: tagFilterNamesText.join(', ') })"
        >
            <PxTag
                v-for="(name, index) in tagFilterNamesText"
                :key="filters.tagIds[index]"
                closable
                @close="removeTagFilter(filters.tagIds[index] ?? '')"
            >
                {{ t('tags.filterLabel', { name }) }}
            </PxTag>
            <PxButton type="text" size="small" @click="clearTagFilter">
                {{ t('toolbar.reset') }}
            </PxButton>
        </div>

        <p v-if="actionError" class="home__fill-error" role="alert">{{ actionError }}</p>
        <p v-if="loadMoreError" class="home__fill-error" role="alert">{{ loadMoreError }}</p>

        <PxStatePanel
            v-if="error"
            :retry-text="t('common.retry')"
            tone="error"
            :title="t('common.error')"
            :message="error"
            @retry="retry"
        />
        <PxStatePanel
            v-else-if="loading && !activeAlbum"
            tone="loading"
            :title="t('common.loading')"
        />

        <GlobalAlbumPanel
            v-else-if="isGlobalAlbum"
            :ready="props.ready"
            :loose-album-id="activeAlbum?.id"
            @back="goHome"
        />

        <Transition v-else name="home-swap" mode="out-in">
            <div
                v-if="activeAlbum"
                :key="`album-${activeAlbum.id}`"
                ref="assetAreaRef"
                class="album-view"
            >
                <!-- 每个页面独占一块内容区：切换只换当前页，滚动位置各自记忆。 -->
                <div
                    v-if="tab === 'assets' || tab === 'favorites'"
                    class="asset-page"
                    :class="{
                        'asset-page--enter': pageEntering,
                        'asset-page--drop': assetDropActive,
                    }"
                    :data-px-drop-import="assetDropEnabled ? 'true' : undefined"
                    @dragenter="onAssetDragEnter"
                    @dragover="onAssetDragOver"
                    @dragleave="onAssetDragLeave"
                    @drop="onAssetDrop"
                >
                    <PxStatePanel v-if="loading" tone="grid" :title="t('common.loading')" />
                    <AlbumAssetPanel
                        v-else
                        :layout="assetLayout"
                        :items="mergedAssets"
                        :has-more="
                            tab === 'favorites' ? favoritesCursor !== null : assetCursor !== null
                        "
                        :loading-more="loadingMore"
                        :thumb-revision="thumbRevision"
                        :album-id="activeAlbum.id"
                        :total="displayAssetTotal"
                        :selected-ids="selectedIds"
                        :start-index="displayAssetStart"
                        @open="openMergedViewer"
                        @favorite="toggleFavorite"
                        @remove="requestDelete"
                        @selection-change="onGridSelection"
                        @context-menu="openAssetMenu"
                        @load-more="tab === 'favorites' ? loadMoreFavorites() : loadMoreAssets()"
                        @seek="onGridSeek"
                    />
                    <!-- 拖放高亮覆盖层：不拦截指针，投放仍由 asset-page 处理。 -->
                    <div
                        v-if="assetDropActive"
                        class="asset-page__drop"
                        :title="t('assets.dropHint')"
                        aria-hidden="true"
                    >
                        {{ assetDropText }}
                    </div>
                </div>
                <GroupBoard
                    v-else-if="tab === 'groups'"
                    ref="groupBoardRef"
                    v-model:mode="groupMode"
                    :album-id="activeAlbum.id"
                    @changed="onGroupsChanged"
                    @keep-best-state="onGroupKeepBestState"
                />
                <AlbumTagsPanel
                    v-else-if="tab === 'tags'"
                    v-model:edit-mode="tagsEditMode"
                    :album-id="activeAlbum.id"
                    :tags="albumTags"
                    :loading="albumTagsLoading"
                    @filter="filterByTag($event.id, $event.name)"
                    @changed="onAlbumTagsChanged"
                />
                <!-- 回收站固定详情列表，不参与页面切换。 -->
                <AlbumTrashPanel
                    v-else-if="tab === 'trash'"
                    :album-id="activeAlbum.id"
                    :items="trashAssets"
                    :has-more="trashCursor !== null"
                    :loading-more="loadingMore"
                    :thumb-revision="thumbRevision"
                    :total="trashTotal ?? undefined"
                    :selected-seqs="selectedSeqs"
                    :selected-ids="selectedIds"
                    @purged="onTrashPurged"
                    @open="openTrashViewer"
                    @restore="restoreAssetFromTrash"
                    @selection-change="onGridSelection"
                    @context-menu="openAssetMenu"
                    @load-more="loadMoreTrash"
                />
                <AlbumSettingsStack
                    v-else
                    :album="activeAlbum"
                    @updated="onAlbumUpdated"
                    @removed="onAlbumRemoved"
                />
            </div>

            <div v-else ref="albumListRef" v-px-scrollbar :key="'album-list'" class="home__albums">
                <!-- 内容分区：最近照片与收藏，带动首页从「列表」变成「相册首页」。 -->
                <HomeDiscover
                    v-if="!albumQuery.search"
                    ref="discoverRef"
                    @open-asset="openRecentAsset"
                    @open-library="openLibrary"
                />
                <!-- 关键词检索无结果时用「没有匹配的相册」，不要显示成还没建相册。 -->
                <div v-if="albums.length === 0" class="px-empty-fill">
                    <PxEmpty
                        icon="folder"
                        :description="albumQuery.search ? t('albums.emptySearch') : t('home.empty')"
                        :hint="albumQuery.search ? '' : t('home.emptyHint')"
                    >
                        <div v-if="!albumQuery.search" class="home__empty-actions">
                            <PxButton size="small" @click="openCreateAlbum('owned')">
                                {{ t('album.create') }}
                            </PxButton>
                            <PxButton size="small" @click="openCreateAlbum('linked')">
                                {{ t('album.linkFolder') }}
                            </PxButton>
                        </div>
                    </PxEmpty>
                </div>
                <template v-else>
                    <AlbumGrid
                        :albums="albums"
                        :cover-revision="coverRevision"
                        @select="openAlbum"
                        @rename="openRenameAlbum"
                        @remove="openRemoveAlbum"
                        @context-menu="openAlbumMenu"
                        @notice="notifySuccess"
                        @imported="onAlbumImported"
                    />
                    <div v-if="albumCursor" class="home__load-more">
                        <PxButton size="small" :loading="albumsLoadingMore" @click="loadMoreAlbums">
                            {{ t('common.more') }}
                        </PxButton>
                    </div>
                </template>
            </div>
        </Transition>

        <BatchActionBar
            v-if="
                activeAlbum &&
                !isGlobalAlbum &&
                (tab === 'assets' || tab === 'favorites' || tab === 'trash')
            "
            :album-id="activeAlbum.id"
            :seqs="selectedSeqs"
            :trash="tab === 'trash'"
            :confirm-delete="confirmBeforeDelete"
            :selectable-count="mergedAssets.length"
            @select-all="onSelectAll"
            @cleared="onBatchCleared"
            @done="onBatchDone"
            @filled="onBatchFilled"
            @rename="openBatchRename"
            @tag="openBatchTag"
        />

        <!-- 选中项被清空时弹窗一并收起，避免留下没有目标资产的空弹窗。 -->
        <BatchRenameDialog
            v-if="activeAlbum && selectedSeqs.length > 0"
            :open="batchRenameOpen"
            :album-id="activeAlbum.id"
            :seqs="selectedSeqs"
            @close="batchRenameOpen = false"
            @done="onBatchRenamed"
        />

        <BatchTagDialog
            v-if="activeAlbum && selectedSeqs.length > 0"
            :open="batchTagOpen"
            :album-id="activeAlbum.id"
            :seqs="selectedSeqs"
            :mode="batchTagMode"
            @close="batchTagOpen = false"
            @done="onBatchTagged"
        />

        <HomeAlbumDialogs
            v-model:open="albumDialogOpen"
            :mode="albumDialogMode"
            :create-mode="createMode"
            :album="albumDialogAlbum"
            @created="onAlbumCreated"
            @renamed="onAlbumRenamed"
            @removed="onAlbumRemoved"
        />

        <ExportDialog
            v-if="activeAlbum"
            :album-id="activeAlbum.id"
            :open="exportOpen"
            :seqs="selectedSeqs.length > 0 ? selectedSeqs : undefined"
            @close="exportOpen = false"
        />

        <ViewerOverlay
            v-if="viewerIndex !== null"
            :items="tab === 'favorites' ? favorites : assets"
            :index="viewerIndex"
            :album-id="activeAlbum?.id ?? undefined"
            @update:index="viewerIndex = $event"
            @close="viewerIndex = null"
            @request-more="tab === 'favorites' ? loadMoreFavorites() : loadMoreAssets()"
            @edit-tags="openTagEditor"
            @favorite="toggleFavorite"
            @remove="requestDelete"
            @tags-changed="onAssetTagsSaved"
        />

        <ViewerOverlay
            v-if="trashViewerIndex !== null && activeAlbum"
            :items="trashAssets"
            :index="trashViewerIndex"
            trash
            @update:index="trashViewerIndex = $event"
            @close="trashViewerIndex = null"
            @restore="restoreFromTrashViewer"
        />

        <AssetTagEditor
            v-if="activeAlbum"
            :album-id="activeAlbum.id"
            :seq="tagEditorSeq"
            :open="tagEditorSeq !== null"
            @close="tagEditorSeq = null"
            @saved="onAssetTagsSaved"
        />

        <AssetDeleteDialog
            :open="deleteTarget !== null"
            :confirm-loading="deleting"
            :tone="viewerIndex !== null || trashViewerIndex !== null ? 'media' : 'default'"
            @confirm="confirmDelete"
            @cancel="deleteTarget = null"
        />

        <PxContextMenu
            :open="contextMenu !== null"
            :x="contextMenu?.x ?? 0"
            :y="contextMenu?.y ?? 0"
            :items="menuItems"
            @select="handleMenuSelect"
            @close="contextMenu = null"
        />
    </section>
</template>

<style scoped src="./home-view.css"></style>
