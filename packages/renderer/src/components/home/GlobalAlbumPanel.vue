<script setup lang="ts">
import { APP_EVENTS, appEventDetail } from '../../lib/app-events'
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
import type { AssetPage, AssetSummary } from '@picturex/contracts'
import {
    PxButton,
    PxDialog,
    PxEmpty,
    PxIcon,
    PxIconButton,
    PxLoadBar,
    PxPageHeader,
    PxPopover,
    PxStatePanel,
    PxTabs,
    PxTag,
    PxToolbar,
} from '@picturex/ui'
import type { PxTabItem } from '@picturex/ui'
import AssetBrowser from '../asset-view/AssetBrowser.vue'
import AssetViewSwitch from '../AssetViewSwitch.vue'
import BatchActionBar from '../BatchActionBar.vue'
import BatchRenameDialog from '../BatchRenameDialog.vue'
import BatchTagDialog from '../BatchTagDialog.vue'
import AssetFilterCard from '../AssetFilterCard.vue'
import GlobalTagsPanel from '../GlobalTagsPanel.vue'
import PxContextMenu from '../PxContextMenu.vue'
import ViewerOverlay from '../viewer/ViewerOverlay.vue'
import type { BatchActionKind } from '../../lib/asset-batch'
import {
    groupAssetsByAlbum,
    isCrossAlbum,
    resolveSelectedAssets,
    runAlbumBatchGroups,
} from '../../lib/asset-batch'
import { useAssetPages, type AssetLayout } from '../../lib/asset-layout'
import {
    isSameLoad,
    libraryFilterKey,
    mergeAssetPage,
    normalizeLibraryFilter,
    reconcileTotal,
    replaceAssetPage,
    type LibraryFilter,
} from '../../lib/library-feed'
import { groupAssets } from '../../lib/plugin-registry'
import { matchesGlobalShortcut } from '../../lib/keybindings'
import { registerKeymapScope } from '../../lib/keymap-scope'
import { createResource, invalidateResource } from '../../lib/resource'
import { usePreferences } from '../../lib/preferences'

import { batchAssets, listLibraryAssets, removeAsset, setAssetFavorite } from '../../lib/engine'
import { t } from '../../lib/i18n'
import { describeIpcError } from '../../lib/ipc-error'
import { notifySuccess } from '../../lib/notify'

/** Component props. */
const props = defineProps<{
    /** Engine ready. */
    ready: boolean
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
const search = ref('')
const favoriteOnly = ref(false)
/** 当前标签筛选的标签 ID 列表；空数组表示不筛选。 */
const tagIds = ref<string[]>([])
/** 标签 ID 到显示名的缓存，用于筛选条与无障碍名称。 */
const tagNames = ref<Record<string, string>>({})
/** 标签页签的标签总数，用于页头副标题。 */
const tagTotal = ref<number | null>(null)
const loading = ref(false)
const loadingMore = ref(false)
const error = ref<string | null>(null)
const actionError = ref<string | null>(null)
/** 正在切换收藏的资产 ID：连点时只保留第一次请求。 */
const favoritePending = new Set<string>()
/** 资产右键菜单；与相册页共用同一套菜单文案与动作语义。 */
const contextMenu = ref<{ asset: AssetSummary; x: number; y: number } | null>(null)

/** 右键菜单项：图库没有相册级动作，只保留打开、收藏与删除。 */
const menuItems = computed<{ key: string; label: string; danger?: boolean }[]>(() => {
    const menu = contextMenu.value
    if (!menu) {
        return []
    }
    return [
        { key: 'open', label: t('menu.open') },
        {
            key: 'favorite',
            label: menu.asset.favorite ? t('menu.unfavorite') : t('menu.favorite'),
        },
        { key: 'delete', label: t('menu.delete'), danger: true },
    ]
})

/**
 * 打开资产右键菜单。
 *
 * @param payload 资产与指针坐标
 * @returns 无
 */
function openAssetMenu(payload: { asset: AssetSummary; x: number; y: number }): void {
    contextMenu.value = payload
}

/**
 * 处理右键菜单选择。
 *
 * @param key 菜单项键
 * @returns 无
 */
function handleMenuSelect(key: string): void {
    const menu = contextMenu.value
    contextMenu.value = null
    if (!menu) {
        return
    }
    if (key === 'open') {
        const index = items.value.findIndex((asset) => asset.id === menu.asset.id)
        if (index >= 0) {
            openViewer(index)
        }
        return
    }
    if (key === 'favorite') {
        void toggleFavorite(menu.asset)
        return
    }
    if (key === 'delete') {
        requestDelete(menu.asset)
    }
}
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
const deleteTarget = ref<AssetSummary | null>(null)
const deleting = ref(false)
/** 全局缩略图修订号：只在整册重建、系统唤醒等全局失效时递增。 */
const thumbRevision = ref(0)
/** 唤醒后的重载标记：只刷新同一个列表，不把页面切回第一页。 */
let resumeRefreshPending = false
/** 键位作用域的释放函数；页面失活时解绑。 */
let unregisterKeymap: (() => void) | null = null

/** 多选模式开关；关闭时批量条与选择集一并隐藏。 */
const selectMode = ref(false)
/** 网格上报的选中资产 ID；跨相册唯一，解析时按 id 还原资产。 */
const selectedIds = ref<string[]>([])
/** 网格实例键；网格选择集无法外部清空，只能重建实例复位。 */
/** 批量提交中。 */
const batchBusy = ref(false)
/** 批量提交错误。 */
const batchError = ref<string | null>(null)
/** 批量重命名弹窗是否可见。 */
const batchRenameOpen = ref(false)
/** 批量打标签弹窗是否可见。 */
const batchTagOpen = ref(false)
/** 批量标签弹窗的写入方式：打标签用 add，去标签用 remove。 */
const batchTagMode = ref<'add' | 'remove'>('add')

/**
 * 打开批量标签弹窗。
 *
 * @param mode 写入方式
 * @returns 无
 */
function openBatchTag(mode: 'add' | 'remove'): void {
    batchTagMode.value = mode
    batchTagOpen.value = true
}

/** 选中资产：资产 ID 经列表还原，跨相册时可能来自多个相册。 */
const selectedAssets = computed<AssetSummary[]>(() =>
    resolveSelectedAssets(items.value, selectedIds.value),
)

/** 选中数量。 */
const selectedCount = computed<number>(() => selectedAssets.value.length)

/** 选中项是否跨多个相册。 */
const crossAlbum = computed<boolean>(() => isCrossAlbum(selectedAssets.value))

/**
 * 单相册选择对应的相册 id。
 *
 * 打标签与重命名弹窗是相册级的，跨相册选择时留空表示这两个动作不可用。
 */
const singleAlbumId = computed<string>(() =>
    crossAlbum.value ? '' : (selectedAssets.value[0]?.albumId ?? ''),
)

/** 单相册选择对应的序号，供相册级弹窗使用。 */
const singleAlbumSeqs = computed<number[]>(() =>
    selectedAssets.value
        .filter((asset) => asset.albumId === singleAlbumId.value)
        .map((asset) => asset.seq),
)

let searchTimer: number | undefined
/** 单次分页请求的超时兜底；超时后解除加载态并允许重试，避免停在骨架屏。 */
const LOAD_TIMEOUT_MS = 15000

/** 加载请求序号：快速切换筛选条件时只保留最后一次结果。 */
let loadRequestId = 0
/** 最近一次加载所用的筛选 key 与游标，用于丢弃已失效的续页。 */
let lastFilterKey = ''
let lastCursor: string | null = null

/**
 * 读取当前筛选条件并归一化。
 *
 * 空白关键词、空白标签 ID 一律视为不筛选，避免同一组条件生成两份不同的请求。
 *
 * @returns 归一化后的筛选条件
 */
function currentFilter(): LibraryFilter {
    return normalizeLibraryFilter({
        search: search.value,
        favorite: favoriteOnly.value,
        tagIds: tagIds.value,
    })
}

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
            page: await withTimeout(listLibraryAssets(currentFilter())),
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
    const filter = currentFilter()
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

/**
 * 重置图库筛选：清空关键词、仅收藏与标签。
 *
 * @returns 无
 */
function resetLibraryFilters(): void {
    favoriteOnly.value = false
    search.value = ''
    tagIds.value = []
    tagNames.value = {}
    nextCursor.value = null
    void load()
}

/** Apply the pending search immediately. */
function submitSearch(): void {
    if (searchTimer !== undefined) {
        window.clearTimeout(searchTimer)
        searchTimer = undefined
    }
    nextCursor.value = null
    void load()
}

/**
 * 按标签筛选图库：切到资产页签并重新取第一页。
 *
 * 关键词与「仅收藏」保持原样，三种筛选可叠加。
 *
 * @param id 标签 ID
 * @param name 标签显示名
 * @returns 无
 */
function filterByTag(id: string, name: string): void {
    const nextTagId = id.trim()
    if (!nextTagId) {
        return
    }
    tab.value = 'assets'
    // 已选标签再次点击即移除，支持多标签同时筛选。
    tagIds.value = tagIds.value.includes(nextTagId)
        ? tagIds.value.filter((value) => value !== nextTagId)
        : [...tagIds.value, nextTagId]
    tagNames.value = { ...tagNames.value, [nextTagId]: name }
    viewerIndex.value = null
    total.value = null
    nextCursor.value = null
    void load()
}

/**
 * 清除标签筛选，保留关键词与「仅收藏」。
 *
 * @returns 无
 */
function clearTagFilter(): void {
    if (tagIds.value.length === 0) {
        return
    }
    tagIds.value = []
    tagNames.value = {}
    total.value = null
    nextCursor.value = null
    void load()
}

/**
 * 从多标签筛选中移除一个标签。
 *
 * @param id 标签 ID
 * @returns 无
 */
function removeTagFilter(id: string): void {
    if (!tagIds.value.includes(id)) {
        return
    }
    tagIds.value = tagIds.value.filter((value) => value !== id)
    total.value = null
    nextCursor.value = null
    void load()
}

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

/** 图库里同一作品的多页合并成一张卡片。 */
const mergedItems = computed(() => groupAssets(items.value))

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
 * Toggle asset favorite.
 *
 * @param asset Asset summary
 * @returns Nothing
 */
async function toggleFavorite(asset: AssetSummary): Promise<void> {
    if (favoritePending.has(asset.id)) {
        return
    }
    favoritePending.add(asset.id)
    try {
        const updated = await setAssetFavorite(asset.albumId, asset.seq, !asset.favorite)
        const index = items.value.findIndex((item) => item.id === updated.id)
        if (index >= 0) {
            items.value.splice(index, 1, updated)
        }
    } catch (caught) {
        actionError.value = describeIpcError(caught, t('common.error'))
    } finally {
        favoritePending.delete(asset.id)
    }
}

/**
 * Move asset to trash and drop it from the list.
 *
 * @param asset Asset summary
 * @returns Nothing
 */
async function removeItem(asset: AssetSummary): Promise<void> {
    try {
        await removeAsset(asset.albumId, asset.seq)
        items.value = items.value.filter((item) => item.id !== asset.id)
        if (viewerIndex.value !== null && viewerIndex.value >= items.value.length) {
            viewerIndex.value = items.value.length > 0 ? items.value.length - 1 : null
        }
    } catch (caught) {
        actionError.value = describeIpcError(caught, t('common.error'))
    }
}

/**
 * Ask for confirmation before moving an asset to trash.
 *
 * @param asset Target asset
 * @returns Nothing
 */
function requestDelete(asset: AssetSummary): void {
    if (!confirmBeforeDelete.value) {
        void removeItem(asset)
        return
    }
    deleteTarget.value = asset
}

/** Confirm and move the pending asset to trash. */
async function confirmDelete(): Promise<void> {
    const target = deleteTarget.value
    if (!target || deleting.value) {
        return
    }
    deleting.value = true
    try {
        await removeItem(target)
    } finally {
        deleting.value = false
        deleteTarget.value = null
    }
}

/**
 * 清空多选状态。
 *
 * 选择集由页面持有（受控），清空即复位勾选，不需要重建网格实例。
 *
 * @returns 无
 */
function clearSelection(): void {
    selectedIds.value = []
    batchRenameOpen.value = false
    batchTagOpen.value = false
    batchError.value = null
}

/**
 * 接收网格的选择集变化。
 *
 * 用户勾选任意瓦片即自动进入多选模式，无需先点开关。
 *
 * @param ids 网格上报的选中资产 ID
 * @returns 无
 */
function onSelectionChange(ids: string[]): void {
    selectedIds.value = ids
    if (ids.length > 0) {
        selectMode.value = true
    }
}

/** 全选当前已加载的卡片；图库按合并后的代表资产计。 */
function onSelectAll(): void {
    onSelectionChange(mergedItems.value.map((asset) => asset.id))
}

/**
 * 批量操作收尾：清空选择、刷新列表并按影响数量提示。
 *
 * @param count 影响数量
 * @param message 结果提示
 * @returns 无
 */
async function finishBatch(count: number, message: string): Promise<void> {
    clearSelection()
    await load()
    if (count > 0) {
        notifySuccess(message)
    }
}

/**
 * 提交批量动作。
 *
 * 图库选中项可能跨相册，而批量路由是相册级的，因此按 albumId 分组逐组提交并累加影响数量。
 *
 * @param action 批量动作
 * @returns 无
 */
async function onBatchAction(action: BatchActionKind): Promise<void> {
    if (batchBusy.value || selectedAssets.value.length === 0) {
        return
    }
    batchBusy.value = true
    batchError.value = null
    try {
        const groups = groupAssetsByAlbum(selectedAssets.value)
        const affected = await runAlbumBatchGroups(groups, (albumId, seqs) =>
            batchAssets(albumId, seqs, action),
        )
        await finishBatch(affected, t('batch.done', { count: affected }))
    } catch (caught) {
        batchError.value =
            caught instanceof Error && caught.message ? caught.message : t('common.error')
        // 前面的相册可能已提交，刷新列表让界面与引擎保持一致；保留选择便于重试。
        await load()
    } finally {
        batchBusy.value = false
    }
}

/**
 * 批量打标签完成。
 *
 * @param count 影响数量
 * @returns 无
 */
async function onBatchTagged(count: number): Promise<void> {
    await finishBatch(
        count,
        t(batchTagMode.value === 'remove' ? 'batch.untagDone' : 'batch.tagDone', { count }),
    )
}

/**
 * 批量重命名完成。
 *
 * @param count 影响数量
 * @returns 无
 */
async function onBatchRenamed(count: number): Promise<void> {
    await finishBatch(count, t('batch.done', { count }))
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

// 关键词防抖只保留最后一次：输入期间在路上的旧请求回来后会因 key 不匹配被丢弃。
watch(search, () => {
    if (searchTimer !== undefined) {
        window.clearTimeout(searchTimer)
    }
    searchTimer = window.setTimeout(() => {
        searchTimer = undefined
        void load()
    }, 300)
})

watch(favoriteOnly, () => {
    // 切筛选时清空游标，避免旧条件的续页混进新条件的第一页。
    nextCursor.value = null
    void load()
})

// 离开资产页签时收起多选，避免批量条残留在标签页上。
watch(tab, (value) => {
    if (value !== 'assets') {
        selectMode.value = false
        clearSelection()
    }
})

onBeforeUnmount(() => {
    if (searchTimer !== undefined) {
        window.clearTimeout(searchTimer)
    }
    unbindWindowListeners()
})
</script>

<template>
    <section class="library" :class="`library--${tab}`">
        <PxPageHeader variant="fixed" size="compact" :title="t('library.title')">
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
            :allow-tag="singleAlbumId !== ''"
            :allow-rename="singleAlbumId !== ''"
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
            :title="t('asset.remove')"
            :ok-text="t('common.confirm')"
            :cancel-text="t('common.cancel')"
            :confirm-loading="deleting"
            @confirm="confirmDelete"
            @cancel="deleteTarget = null"
        >
            <p class="library__hint">{{ t('assets.deleteConfirm') }}</p>
        </PxDialog>
    </section>
</template>

<style scoped>
.library {
    display: flex;
    flex: 1;
    min-width: 0;
    min-height: 0;
    flex-direction: column;
}

/* 返回键：透明无边框，只留符号。 */
.library__back {
    border: 0 !important;
    background: transparent !important;
}

/* 窄屏：标题与工具按钮压成一行；页签给最小宽度并居中。 */
@media (max-width: 599px) {
    .library :deep(.px-page-header) {
        flex-wrap: nowrap;
        align-items: center;
        gap: var(--px-space-8);
    }

    /* 标题吃掉剩余宽度：leading 与动作区固定，标题用 flex-grow 从 0 撑开。 */
    .library :deep(.px-page-header .px-page-titles) {
        width: 0;
        flex: 1 1 0%;
        min-width: 0;
    }

    .library :deep(.px-page-header .px-page-title) {
        font-size: var(--px-font-size-22);
    }

    .library :deep(.px-page-header .px-page-subtitle) {
        display: none;
    }

    .library :deep(.px-page-header .px-page-actions) {
        width: auto;
        max-width: 62%;
        flex: 0 0 auto;
        flex-wrap: nowrap;
        overflow: hidden;
    }

    /* 媒体页没有标签工具栏：让出宽度给标题，三个图标按钮保持一行。 */
    .library--assets .library__header-tools {
        display: none;
    }

    .library__toolbar {
        flex: 0 0 auto;
        min-width: 0;
    }

    /* 标签页的搜索/排序工具条独占一行，不参与页头挤压。 */
    .library--tags .px-page-header {
        flex-wrap: wrap;
    }

    .library--tags .library__header-tools {
        flex: 1 1 100%;
    }

    .library__tabs :deep(.px-tabs__item) {
        min-width: 72px;
        justify-content: center;
        text-align: center;
    }
}

/* 资产页面容器：三个页面共用同一块内容区，切换时整块淡入并上移 6px。 */
.asset-page {
    display: flex;
    flex: 1;
    min-width: 0;
    min-height: 0;
    flex-direction: column;
}

.asset-page--enter {
    animation: asset-page-enter 160ms var(--px-ease-standard) both;
}

@keyframes asset-page-enter {
    from {
        opacity: 0;
        transform: translateY(6px);
    }
}

@media (prefers-reduced-motion: reduce) {
    .asset-page--enter {
        animation: none;
    }
}

/* 与相册页同一套胶囊页签：外边距只留水平与顶部，底部间距交给内容区。 */
.library__tabs {
    flex: 0 0 auto;
    margin: var(--px-space-12) var(--px-page-gutter) 0;
}

/* 与相册页头一致的封面占位。 */
.library__cover {
    display: flex;
    width: 44px;
    height: 44px;
    flex: 0 0 auto;
    align-items: center;
    justify-content: center;
    margin-inline-start: var(--px-space-8);
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-12);
    background: var(--px-color-bg-2);
    color: var(--px-color-text-3);
}

@media (max-width: 599px) {
    .library__cover {
        width: 36px;
        height: 36px;
        border-radius: var(--px-radius-8);
    }
}

.library__tab {
    height: auto;
    padding: var(--px-space-8) var(--px-space-12);
    border: 0 !important;
    border-radius: 0 !important;
    border-block-end: 2px solid transparent !important;
    background: transparent !important;
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-14);
}

.library__tab:hover {
    background: transparent !important;
    color: var(--px-color-text-1) !important;
}

.library__tab--active,
.library__tab--active:hover {
    border-block-end-color: var(--px-color-brand) !important;
    color: var(--px-color-brand) !important;
    font-weight: var(--px-font-weight-medium);
}

/* 媒体工具栏与标签页工具栏同一条水平线：都在页签之下、内容之上。 */
/* 工具栏进入页头后不再自带页边距。 */
.library__toolbar {
    display: flex;
    align-items: center;
    gap: var(--px-space-8);
    padding: 0;
}

.library__header-tools {
    display: flex;
    min-width: 0;
    flex: 1 1 auto;
    justify-content: flex-end;
}

.library__toolbar-spacer {
    flex: 1;
}

/* 筛选状态圆点不参与布局。 */
.library__filter {
    position: relative;
}

.library__filter-dot {
    position: absolute;
    width: 6px;
    height: 6px;
    inset-block-start: 6px;
    inset-inline-end: 6px;
    border-radius: var(--px-radius-full);
    background: var(--px-color-brand);
    pointer-events: none;
}

/* 图库的筛选卡比相册工具栏更宽：字段说明独占一行，280 与旧卡片一致。 */
.library__filter-card {
    width: 280px;
}

.library__filter-bar {
    display: flex;
    align-items: center;
    gap: var(--px-space-8);
    padding: 0 var(--px-page-gutter) var(--px-space-8);
}

/* 筛选条沿用扁平风：1px 描边 + 底色明度差，无阴影。 */
.library__filter-bar :deep(.ant-tag) {
    margin: 0;
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-8);
    background: var(--px-color-bg-2);
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-12);
}

.library__filter-bar :deep(.ant-tag-close-icon) {
    color: var(--px-color-text-3);
}

.library__filter-bar :deep(.ant-tag-close-icon:hover) {
    color: var(--px-color-text-1);
}

.library__notice {
    display: flex;
    align-items: center;
    gap: var(--px-space-8);
    margin: 0 var(--px-page-gutter) var(--px-space-8);
    padding: var(--px-space-8) var(--px-space-12);
    border: 1px solid color-mix(in srgb, var(--px-color-danger) 32%, transparent);
    border-radius: var(--px-radius-8);
    background: color-mix(in srgb, var(--px-color-danger) 10%, transparent);
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-12);
}

.library__notice-text {
    flex: 1;
    min-width: 0;
}

.library__tab {
    height: auto;
    padding: var(--px-space-4) var(--px-space-12);
    border: 0;
    border-radius: var(--px-radius-12);
    background: transparent;
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-14);
    cursor: pointer;
    transition:
        background var(--px-motion-fast) var(--px-ease-standard),
        color var(--px-motion-fast) var(--px-ease-standard);
}

.library__tab:hover {
    /* AntdvNext hover rules are more specific; keep the native tab look. */
    border: 0 !important;
    background: color-mix(in srgb, var(--px-color-text-1) 6%, transparent) !important;
    color: var(--px-color-text-1) !important;
}

.library__tab--active {
    background: color-mix(in srgb, var(--px-color-brand) 12%, transparent);
    color: var(--px-color-brand);
    font-weight: var(--px-font-weight-medium);
}

.library__tab--active:hover {
    border: 0 !important;
    background: color-mix(in srgb, var(--px-color-brand) 12%, transparent) !important;
    color: var(--px-color-brand) !important;
}

.library__tab:focus-visible {
    outline: none !important;
    box-shadow: var(--px-focus-ring) !important;
}

.library__search {
    width: 220px;
}

.library__favorite {
    display: inline-flex;
    align-items: center;
    gap: var(--px-space-8);
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    white-space: nowrap;
}

.library__favorite-label {
    cursor: default;
}

.library__hint {
    margin: 0;
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-14);
    line-height: var(--px-line-height-relaxed);
}

@media (max-width: 599px) {
    .library__search {
        width: 100%;
        flex-basis: 100%;
    }
}
</style>
