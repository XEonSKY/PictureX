<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { GlobalTag } from '../contracts'
import PxButton from '../design-system/components/PxButton.vue'
import PxDialog from '../design-system/components/PxDialog.vue'
import PxDropdown from '../design-system/components/PxDropdown.vue'
import PxEmpty from '../design-system/components/PxEmpty.vue'
import PxIconButton from '../design-system/components/PxIconButton.vue'
import PxIcon from '../design-system/components/PxIcon.vue'
import PxInput from '../design-system/components/PxInput.vue'
import PxSelect from '../design-system/components/PxSelect.vue'
import PxStatePanel from '../design-system/components/PxStatePanel.vue'
import {
    createTag,
    deleteTag,
    exportTags,
    importTags,
    listDirectory,
    listGlobalTags,
    mergeTag,
    renameTag,
    updateGlobalTag,
} from '../util/engine'
import { GLOBAL_TAGS_PAGE_SIZE, invalidateGlobalTags, useGlobalTagPage } from '../util/global-tags'
import { formatBytes } from '../util/format'
import TagChip from './TagChip.vue'
import { t } from '../util/i18n'
import { describeIpcError } from '../util/ipc-error'

/** 组件事件。 */
const emit = defineEmits<{
    /** 点击标签，请求按该标签筛选图库资产。 */
    filter: [payload: { id: string; name: string }]
    /** 标签总数变化，供页面副标题显示 */
    total: [count: number]
}>()

/** 「新建标签」下拉菜单：新建与 JSON 导入导出合并为一个入口。 */
const createMenuItems = computed<{ key: string; label: string; disabled: boolean }[]>(() => [
    { key: 'create', label: t('tags.create'), disabled: false },
    { key: 'export', label: t('tags.export'), disabled: exporting.value },
    { key: 'import', label: t('tags.import'), disabled: false },
])

/**
 * 处理新建标签下拉菜单。
 *
 * @param key 菜单键
 * @returns 无
 */
function onCreateMenu(key: string): void {
    if (key === 'create') {
        openCreate()
        return
    }
    if (key === 'export') {
        void runExport()
        return
    }
    if (key === 'import') {
        openImport()
    }
}

/** 当前页标签。 */
const items = ref<GlobalTag[]>([])
/** 是否正在加载。 */
const loading = ref(false)
/** 最近一次加载错误。 */
const error = ref<string | null>(null)
/** 满足当前筛选条件的标签总数。 */
const total = ref(0)
/** 下一页游标；为 null 表示没有更多。 */
const nextCursor = ref<string | null>(null)
/** 排序方式。 */
const sort = ref<'count' | 'name' | 'recent'>('count')
/** 搜索关键词。 */
const search = ref('')
/** 标签列表请求序号：丢弃过期响应。 */
let loadToken = 0
/** 搜索防抖定时器。 */
let searchTimer: number | undefined

/** 排序下拉选项。 */
const sortOptions = computed(() => [
    { label: t('tags.sortCount'), value: 'count' },
    { label: t('tags.sortName'), value: 'name' },
    { label: t('tags.sortRecent'), value: 'recent' },
])

/**
 * 拉取一页标签；reset 为真时从第一页重新开始。
 *
 * @param reset 是否重置到第一页
 * @returns 无
 */
async function loadTags(reset: boolean): Promise<void> {
    const token = ++loadToken
    loading.value = true
    error.value = null
    try {
        const first = reset ? null : nextCursor.value
        const page = await listGlobalTags({
            ...(search.value.trim() ? { search: search.value.trim() } : {}),
            sort: sort.value,
            limit: GLOBAL_TAGS_PAGE_SIZE,
            ...(first ? { cursor: first } : {}),
        })
        if (token !== loadToken) {
            return
        }
        items.value = reset ? page.items : [...items.value, ...page.items]
        total.value = page.total
        nextCursor.value = page.nextCursor
        emit('total', page.total)
    } catch (caught) {
        if (token !== loadToken) {
            return
        }
        error.value = describeIpcError(caught, '') || null
    } finally {
        if (token === loadToken) {
            loading.value = false
        }
    }
}

/**
 * 标签列表滚到接近底部时自动补页。
 *
 * @param event 滚动事件
 * @returns 无
 */
function onTagsScroll(event: Event): void {
    const node = event.currentTarget as HTMLElement
    cloudScrollTop.value = node.scrollTop
    cloudViewportHeight.value = node.clientHeight
    if (nextCursor.value === null || loading.value) {
        return
    }
    if (node.scrollHeight - node.scrollTop - node.clientHeight <= 240) {
        void loadTags(false)
    }
}

/** 搜索框输入：防抖后重新拉第一页。 */
function onSearchInput(): void {
    if (searchTimer !== undefined) {
        window.clearTimeout(searchTimer)
    }
    searchTimer = window.setTimeout(() => {
        void loadTags(true)
    }, 250)
}

const busy = ref(false)
const actionError = ref<string | null>(null)

const createOpen = ref(false)
const createName = ref('')

/** 正在编辑颜色的标签。 */
const colorTarget = ref<GlobalTag | null>(null)

/** 颜色输入值，空字符串表示按名称自动配色。 */
const colorValue = ref('')

/** 颜色格式错误提示。 */
const colorError = ref<string | null>(null)

/** 颜色更新成功后的内联提示。 */
const colorDone = ref<string | null>(null)

/** 颜色成功提示的隐藏定时器。 */
let colorDoneTimer: number | undefined
const renameTarget = ref<GlobalTag | null>(null)
const renameName = ref('')
const deleteTarget = ref<GlobalTag | null>(null)
const mergeTarget = ref<GlobalTag | null>(null)
const mergeInto = ref('')

/** 导出进行中。 */
const exporting = ref(false)

/** 导入对话框是否打开。 */
const importOpen = ref(false)

/** 导入文件所在目录；空字符串表示尚未选择。 */
const importDir = ref('')

/** 目录中可选的 JSON 文件。 */
const importFiles = ref<{ name: string; path: string; size: number }[]>([])

/** 选中的 JSON 文件绝对路径。 */
const importPath = ref('')

/** 导入模式：merge 只新增与更新同名标签，replace 先清空全部标签。 */
const importMode = ref<'merge' | 'replace'>('merge')

/** 导入文件列表读取中。 */
const importLoading = ref(false)

/** 导入执行中。 */
const importing = ref(false)

/** 替换模式的二次确认是否打开。 */
const replaceConfirmOpen = ref(false)

/** 导入对话框内的错误提示。 */
const importError = ref<string | null>(null)

/** 导入导出的内联状态提示；tone 决定颜色。 */
const ioStatus = ref<{ tone: 'ok' | 'error'; text: string } | null>(null)

/** 导入方式下拉选项。 */
const importModeOptions = computed(() => [
    { label: t('tags.importMode.merge'), value: 'merge' },
    { label: t('tags.importMode.replace'), value: 'replace' },
])

/** Merge target options: every other global tag. */
const mergeOptions = computed(() =>
    mergeTarget.value
        ? items.value
              .filter((tag) => tag.id !== mergeTarget.value?.id)
              .map((tag) => ({ label: tag.displayName, value: tag.id }))
        : [],
)

/** 服务端已按关键字筛选，模板直接渲染本页结果。 */
const filteredTags = computed(() => items.value)

/** 标签云滚动容器。 */
const cloudElement = ref<HTMLElement | null>(null)
/** 标签云容器宽度（像素）。 */
const cloudWidth = ref(900)
/** 标签云视口高度（像素）。 */
const cloudViewportHeight = ref(520)
/** 标签云当前滚动位置。 */
const cloudScrollTop = ref(0)
/** 虚拟网格单格最小宽度。 */
const tagCellMinWidth = 150
/** 网格间距（与 CSS gap 一致）。 */
const tagGridGap = 8
/** 单行高度（TagChip 固定行高 + 间距）。 */
const tagRowStride = 40
/** 视口上下预渲染行数。 */
const tagOverscanRows = 4
/** 根据容器宽度计算的列数。 */
const tagColumns = computed<number>(() =>
    Math.max(1, Math.floor((cloudWidth.value + tagGridGap) / (tagCellMinWidth + tagGridGap))),
)
/** 网格总行数。 */
const tagRowCount = computed<number>(() => Math.ceil(filteredTags.value.length / tagColumns.value))
/** 窗口起始行。 */
const tagStartRow = computed<number>(() =>
    Math.max(0, Math.floor(cloudScrollTop.value / tagRowStride) - tagOverscanRows),
)
/** 窗口结束行（不含）。 */
const tagEndRow = computed<number>(() =>
    Math.min(
        tagRowCount.value,
        Math.ceil((cloudScrollTop.value + cloudViewportHeight.value) / tagRowStride) +
            tagOverscanRows,
    ),
)
/** 实际渲染的标签：仅视口附近窗口，其余行用上下占位撑起滚动条。 */
const renderedTags = computed<GlobalTag[]>(() =>
    filteredTags.value.slice(
        tagStartRow.value * tagColumns.value,
        tagEndRow.value * tagColumns.value,
    ),
)
/** 窗口上方占位高度。 */
const tagTopSpacer = computed<number>(() => tagStartRow.value * tagRowStride)
/** 窗口下方占位高度。 */
const tagBottomSpacer = computed<number>(
    () => Math.max(0, tagRowCount.value - tagEndRow.value) * tagRowStride,
)
/** 虚拟网格列模板。 */
const tagGridStyle = computed<Record<string, string>>(() => ({
    gridTemplateColumns: `repeat(${String(tagColumns.value)}, minmax(0, 1fr))`,
}))
/** 容器尺寸观察器。 */
let tagResizeObserver: ResizeObserver | null = null

watch(cloudElement, (element, previous) => {
    if (previous && tagResizeObserver) {
        tagResizeObserver.unobserve(previous)
    }
    if (element && tagResizeObserver) {
        tagResizeObserver.observe(element)
        cloudWidth.value = element.clientWidth
        cloudViewportHeight.value = element.clientHeight
    }
})

watch(filteredTags, () => {
    cloudScrollTop.value = 0
    if (cloudElement.value) {
        cloudElement.value.scrollTop = 0
    }
})

/** Whether the empty state comes from an active search. */
const filtered = computed(() => search.value.trim().length > 0)

/** 重新拉取第一页（增删改之后调用）。 */
async function load(): Promise<void> {
    invalidateGlobalTags()
    await loadTags(true)
}

/**
 * 颜色输入是否合法：留空表示清除颜色（按名称自动配色）。
 */
const colorValid = computed<boolean>(
    () => colorValue.value === '' || /^#[0-9a-f]{6}$/.test(colorValue.value),
)

/** 预览色块的样式：留空时交给样式里的占位描边。 */
const colorPreviewStyle = computed<Record<string, string> | undefined>(() =>
    colorValid.value && colorValue.value !== '' ? { backgroundColor: colorValue.value } : undefined,
)

/**
 * 归一化颜色输入：只保留十六进制字符，自动补井号，最多 6 位并转小写。
 *
 * @param value 输入框原始值
 * @returns 归一化后的颜色文本，无有效字符时为空字符串
 */
function normalizeColorInput(value: string): string {
    const hex = value
        .trim()
        .toLowerCase()
        .replace(/^#/, '')
        .replace(/[^0-9a-f]/g, '')
        .slice(0, 6)
    return hex.length > 0 ? '#' + hex : ''
}

/**
 * 接收颜色输入并同步归一化结果。
 *
 * @param value 输入框原始值
 * @returns 无
 */
function onColorInput(value: string): void {
    colorValue.value = normalizeColorInput(value)
    colorError.value = null
}

/**
 * 为标签打开颜色编辑面板。
 *
 * @param tag 目标标签
 * @returns 无
 */
function openColor(tag: GlobalTag): void {
    colorTarget.value = tag
    colorValue.value = tag.color ?? ''
    colorError.value = null
}

/** 保存颜色；留空表示清除颜色，成功后就地刷新缓存并提示。 */
async function submitColor(): Promise<void> {
    const target = colorTarget.value
    if (!target || busy.value) {
        return
    }
    // 只接受完整的六位色值，半截输入留在对话框里等待补全。
    if (!colorValid.value) {
        colorError.value = t('tags.colorHint')
        return
    }
    busy.value = true
    colorError.value = null
    try {
        await updateGlobalTag(target.id, {
            displayName: target.displayName,
            color: colorValue.value === '' ? null : colorValue.value,
        })
        colorTarget.value = null
        await load()
        showColorDone()
    } catch (caught) {
        colorError.value = describeIpcError(caught, t('common.error'))
    } finally {
        busy.value = false
    }
}

/** 短暂显示颜色更新成功提示。 */
function showColorDone(): void {
    colorDone.value = t('tags.colorDone')
    if (colorDoneTimer !== undefined) {
        window.clearTimeout(colorDoneTimer)
    }
    colorDoneTimer = window.setTimeout(() => {
        colorDone.value = null
        colorDoneTimer = undefined
    }, 4000)
}

/** Open the create dialog. */
function openCreate(): void {
    actionError.value = null
    createName.value = ''
    createOpen.value = true
}

/** Create a global tag. */
async function submitCreate(): Promise<void> {
    const name = createName.value.trim()
    if (!name || busy.value) {
        return
    }
    busy.value = true
    try {
        await createTag(name)
        createOpen.value = false
        await load()
    } catch (caught) {
        actionError.value = describeIpcError(caught, t('common.error'))
    } finally {
        busy.value = false
    }
}

/**
 * Open the rename dialog for a tag.
 *
 * @param tag Target tag
 * @returns Nothing
 */
function openRename(tag: GlobalTag): void {
    actionError.value = null
    renameTarget.value = tag
    renameName.value = tag.displayName
}

/** Rename the pending tag. */
async function submitRename(): Promise<void> {
    const target = renameTarget.value
    const name = renameName.value.trim()
    if (!target || !name || busy.value) {
        return
    }
    busy.value = true
    try {
        await renameTag(target.id, name)
        renameTarget.value = null
        await load()
    } catch (caught) {
        actionError.value = describeIpcError(caught, t('common.error'))
    } finally {
        busy.value = false
    }
}

/**
 * Open the merge dialog for a tag.
 *
 * @param tag Source tag
 * @returns Nothing
 */
function openMerge(tag: GlobalTag): void {
    actionError.value = null
    mergeTarget.value = tag
    mergeInto.value = ''
}

/** Merge the source tag into the selected target. */
async function submitMerge(): Promise<void> {
    const target = mergeTarget.value
    if (!target || !mergeInto.value || busy.value) {
        return
    }
    busy.value = true
    try {
        await mergeTag(target.id, mergeInto.value)
        mergeTarget.value = null
        await load()
    } catch (caught) {
        actionError.value = describeIpcError(caught, t('common.error'))
    } finally {
        busy.value = false
    }
}

/** Delete the pending tag. */
async function submitDelete(): Promise<void> {
    const target = deleteTarget.value
    if (!target || busy.value) {
        return
    }
    busy.value = true
    try {
        await deleteTag(target.id)
        deleteTarget.value = null
        await load()
    } catch (caught) {
        actionError.value = describeIpcError(caught, t('common.error'))
    } finally {
        busy.value = false
    }
}

/**
 * 把标签导出到所选目录。
 *
 * 目录由系统对话框选择；导出结果只含名称、显示名与颜色，不含资产绑定。
 *
 * @returns 无
 */
async function runExport(): Promise<void> {
    if (exporting.value || busy.value) {
        return
    }
    const directory = await window.picturex.app.pickDirectory()
    if (!directory) {
        return
    }
    exporting.value = true
    ioStatus.value = null
    try {
        const result = await exportTags(directory)
        ioStatus.value = { tone: 'ok', text: t('tags.exported', { count: result.count }) }
    } catch (caught) {
        ioStatus.value = {
            tone: 'error',
            text: describeIpcError(caught, t('common.error')),
        }
    } finally {
        exporting.value = false
    }
}

/** 打开导入对话框并立即选择 JSON 所在目录。 */
function openImport(): void {
    importOpen.value = true
    importDir.value = ''
    importFiles.value = []
    importPath.value = ''
    importMode.value = 'merge'
    importError.value = null
    ioStatus.value = null
    void chooseImportDir()
}

/**
 * 选择 JSON 文件所在目录并列出其中的 JSON 文件。
 *
 * 目录通过系统对话框选择，文件列表复用引擎的根目录读取接口。
 *
 * @returns 无
 */
async function chooseImportDir(): Promise<void> {
    const directory = await window.picturex.app.pickDirectory()
    if (!directory) {
        return
    }
    importDir.value = directory
    importPath.value = ''
    importError.value = null
    importLoading.value = true
    try {
        const entries = await listDirectory(directory)
        importFiles.value = entries.items
            .filter((entry) => !entry.isDirectory && entry.name.toLowerCase().endsWith('.json'))
            .map((entry) => ({ name: entry.name, path: entry.path, size: entry.size }))
        importPath.value = importFiles.value[0]?.path ?? ''
    } catch (caught) {
        importFiles.value = []
        importError.value = describeIpcError(caught, t('common.error'))
    } finally {
        importLoading.value = false
    }
}

/**
 * 切换导入方式。
 *
 * @param value 下拉框回传的模式值
 * @returns 无
 */
function changeImportMode(value: string): void {
    importMode.value = value === 'replace' ? 'replace' : 'merge'
}

/** 提交导入：替换模式先经过二次确认，其余直接执行。 */
function submitImport(): void {
    if (importPath.value === '' || importing.value) {
        return
    }
    if (importMode.value === 'replace') {
        replaceConfirmOpen.value = true
        return
    }
    void runImport()
}

/** 二次确认替换后真正执行导入。 */
function confirmReplace(): void {
    replaceConfirmOpen.value = false
    void runImport()
}

/**
 * 执行导入并在成功后刷新标签列表。
 *
 * @returns 无
 */
async function runImport(): Promise<void> {
    const path = importPath.value
    if (path === '' || importing.value) {
        return
    }
    importing.value = true
    importError.value = null
    ioStatus.value = null
    try {
        const result = await importTags(path, importMode.value)
        ioStatus.value = {
            tone: 'ok',
            text: t('tags.imported', {
                created: result.created,
                updated: result.updated,
                removed: result.removed,
                skipped: result.skipped,
            }),
        }
        importOpen.value = false
        await load()
    } catch (caught) {
        importError.value = describeIpcError(caught, t('common.error'))
    } finally {
        importing.value = false
    }
}

onMounted(() => {
    tagResizeObserver = new ResizeObserver((entries) => {
        const entry = entries[0]
        if (!entry) {
            return
        }
        cloudWidth.value = entry.contentRect.width
        cloudViewportHeight.value = entry.contentRect.height
    })
    if (cloudElement.value) {
        tagResizeObserver.observe(cloudElement.value)
        cloudWidth.value = cloudElement.value.clientWidth
        cloudViewportHeight.value = cloudElement.value.clientHeight
    }
    // 启动时已预取首屏：先渲染缓存，再静默刷新，切到标签页不再等一次请求。
    const page = useGlobalTagPage()
    if (page.loaded() && search.value.trim() === '' && sort.value === 'count') {
        items.value = page.items.value
        total.value = page.total.value
        nextCursor.value = page.nextCursor.value
        emit('total', total.value)
    }
    void loadTags(true)
})

onBeforeUnmount(() => {
    tagResizeObserver?.disconnect()
    tagResizeObserver = null
    if (colorDoneTimer !== undefined) {
        window.clearTimeout(colorDoneTimer)
        colorDoneTimer = undefined
    }
    if (searchTimer !== undefined) {
        window.clearTimeout(searchTimer)
        searchTimer = undefined
    }
})
</script>

<template>
    <section class="tags-panel">
        <Teleport to="#library-tag-toolbar">
            <div class="tags-panel__bar">
                <PxInput
                    v-model="search"
                    class="tags-panel__search"
                    :placeholder="t('tags.search')"
                    @update:model-value="onSearchInput"
                />
                <PxSelect
                    v-model="sort"
                    class="tags-panel__sort"
                    :options="sortOptions"
                    @update:model-value="loadTags(true)"
                />
                <span class="tags-panel__total">
                    {{ t('tags.count', { count: total }) }}
                </span>
                <span class="tags-panel__spacer" />
                <PxDropdown :items="createMenuItems" @select="onCreateMenu">
                    <PxButton type="primary">
                        <PxIcon name="plus" :size="16" />
                        {{ t('tags.create') }}
                    </PxButton>
                </PxDropdown>
            </div>
        </Teleport>

        <p class="tags-panel__hint">{{ t('tags.hint') }}</p>

        <p
            v-if="ioStatus"
            class="tags-panel__io-status"
            :class="ioStatus.tone === 'ok' ? 'tags-panel__ok' : 'tags-panel__error'"
            :role="ioStatus.tone === 'ok' ? 'status' : 'alert'"
        >
            {{ ioStatus.text }}
        </p>

        <p v-if="actionError" class="tags-panel__error" role="alert">{{ actionError }}</p>
        <p v-else-if="colorDone" class="tags-panel__ok" role="status">{{ colorDone }}</p>

        <PxStatePanel
            v-if="error"
            :retry-text="t('common.retry')"
            tone="error"
            :title="t('common.error')"
            :message="error"
            @retry="load"
        />
        <PxStatePanel
            v-else-if="loading && items.length === 0"
            tone="loading"
            :title="t('common.loading')"
        />
        <div v-else-if="filteredTags.length === 0" class="px-empty-fill">
            <PxEmpty :description="filtered ? t('tags.noResult') : t('tags.empty')" />
        </div>
        <div
            v-else
            ref="cloudElement"
            v-px-scrollbar
            class="tags-panel__cloud tags-panel__cloud--virtual"
            :style="tagGridStyle"
            @scroll.passive="onTagsScroll"
        >
            <div
                v-if="tagTopSpacer > 0"
                class="tags-panel__spacer"
                :style="{ height: `${tagTopSpacer}px` }"
                aria-hidden="true"
            />
            <!-- 单枚标签自带悬停状态，动作展开只重渲染这一枚，不牵动整页列表。 -->
            <TagChip
                v-for="tag in renderedTags"
                :key="tag.id"
                class="tags-panel__chip"
                :tag="tag"
                @filter="emit('filter', { id: tag.id, name: tag.displayName || tag.name })"
                @color="openColor(tag)"
                @rename="openRename(tag)"
                @merge="openMerge(tag)"
                @remove="deleteTarget = tag"
            />
            <div
                v-if="tagBottomSpacer > 0"
                class="tags-panel__spacer"
                :style="{ height: `${tagBottomSpacer}px` }"
                aria-hidden="true"
            />
            <!-- 标签按页加载；还有下一页时在列表末尾提供继续加载，避免首屏之外的标签看不到。 -->
            <div v-if="nextCursor !== null" class="tags-panel__more">
                <PxButton size="small" :loading="loading" @click="loadTags(false)">
                    {{ t('common.loadMore') }}
                </PxButton>
            </div>
        </div>

        <PxDialog
            :open="createOpen"
            :title="t('tags.create')"
            :ok-text="t('common.confirm')"
            :cancel-text="t('common.cancel')"
            :confirm-loading="busy"
            @confirm="submitCreate"
            @cancel="createOpen = false"
        >
            <div class="tag-form">
                <PxInput v-model="createName" :placeholder="t('tags.namePlaceholder')" />
                <span class="tag-form__hint">{{ t('tags.globalHint') }}</span>
            </div>
        </PxDialog>

        <PxDialog
            :open="renameTarget !== null"
            :title="t('tags.rename')"
            :ok-text="t('common.confirm')"
            :cancel-text="t('common.cancel')"
            :confirm-loading="busy"
            @confirm="submitRename"
            @cancel="renameTarget = null"
        >
            <PxInput v-model="renameName" :placeholder="t('tags.namePlaceholder')" />
        </PxDialog>

        <PxDialog
            :open="mergeTarget !== null"
            :title="t('tags.merge')"
            :ok-text="t('common.confirm')"
            :cancel-text="t('common.cancel')"
            :confirm-loading="busy"
            @confirm="submitMerge"
            @cancel="mergeTarget = null"
        >
            <div class="tag-form">
                <span class="tag-form__hint">{{ t('tags.mergeHint') }}</span>
                <PxSelect
                    v-model="mergeInto"
                    :options="mergeOptions"
                    :placeholder="t('tags.mergeTo')"
                />
            </div>
        </PxDialog>

        <PxDialog
            :open="colorTarget !== null"
            :title="t('tags.color')"
            :ok-text="t('tags.colorSave')"
            :cancel-text="t('common.cancel')"
            :confirm-loading="busy"
            @confirm="submitColor"
            @cancel="colorTarget = null"
        >
            <div class="tag-form">
                <div class="tag-color">
                    <span
                        class="tag-color__preview"
                        :class="{ 'tag-color__preview--empty': colorValue === '' }"
                        :style="colorPreviewStyle"
                        aria-hidden="true"
                    />
                    <PxInput
                        :model-value="colorValue"
                        placeholder="#RRGGBB"
                        @update:model-value="onColorInput"
                    />
                </div>
                <span
                    class="tag-form__hint"
                    :class="{ 'tag-form__hint--error': colorError !== null }"
                >
                    {{ colorError ?? t('tags.colorHint') }}
                </span>
            </div>
        </PxDialog>

        <PxDialog
            :open="deleteTarget !== null"
            :title="t('tags.delete')"
            :ok-text="t('common.confirm')"
            :cancel-text="t('common.cancel')"
            :confirm-loading="busy"
            @confirm="submitDelete"
            @cancel="deleteTarget = null"
        >
            <p class="tag-form__hint">{{ t('tags.deleteConfirm') }}</p>
        </PxDialog>

        <PxDialog
            :open="importOpen"
            :title="t('tags.import')"
            :ok-text="t('common.confirm')"
            :cancel-text="t('common.cancel')"
            :confirm-loading="importing"
            @confirm="submitImport"
            @cancel="importOpen = false"
        >
            <div class="tag-form">
                <div class="tag-import__dir">
                    <code class="tag-import__path px-selectable">{{ importDir || '—' }}</code>
                    <PxIconButton
                        size="small"
                        type="text"
                        :label="t('tags.import')"
                        @click="chooseImportDir"
                    >
                        <PxIcon name="folder" :size="16" />
                    </PxIconButton>
                </div>

                <PxStatePanel v-if="importLoading" tone="loading" :title="t('common.loading')" />
                <PxEmpty v-else-if="importFiles.length === 0" :description="t('common.empty')" />
                <ul v-else v-px-scrollbar class="tag-import__files">
                    <li v-for="file in importFiles" :key="file.path">
                        <button
                            type="button"
                            class="tag-import__file"
                            :class="{ 'tag-import__file--on': file.path === importPath }"
                            @click="importPath = file.path"
                        >
                            <span class="tag-import__name">{{ file.name }}</span>
                            <span class="tag-import__size">{{ formatBytes(file.size) }}</span>
                        </button>
                    </li>
                </ul>

                <div class="tag-import__mode">
                    <span class="tag-form__hint">{{ t('tags.importMode') }}</span>
                    <PxSelect
                        :model-value="importMode"
                        :options="importModeOptions"
                        @update:model-value="changeImportMode"
                    />
                </div>

                <p v-if="importError" class="tags-panel__error" role="alert">{{ importError }}</p>
            </div>
        </PxDialog>

        <PxDialog
            :open="replaceConfirmOpen"
            :title="t('tags.importMode.replace')"
            :ok-text="t('common.confirm')"
            :cancel-text="t('common.cancel')"
            :confirm-loading="importing"
            @confirm="confirmReplace"
            @cancel="replaceConfirmOpen = false"
        >
            <p class="tag-form__hint tag-form__hint--warn">
                {{ t('tags.importReplaceConfirm') }}
            </p>
        </PxDialog>
    </section>
</template>

<style scoped>
.tags-panel {
    display: flex;
    flex: 1;
    min-height: 0;
    flex-direction: column;
    gap: var(--px-space-12);
    /* 纵向节奏放这里；水平边距交给内部各段与滚动宿主，滚动条贴住窗口右缘。 */
    padding-block: var(--px-space-8) var(--px-page-gutter);
}

.tags-panel__hint,
.tags-panel__io-status,
.tags-panel__error,
.tags-panel__ok {
    padding-inline: var(--px-page-gutter);
}

.tags-panel__bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--px-space-8);
}

.tags-panel__search {
    min-width: 200px;
    max-width: 360px;
    flex: 1 1 280px;
}

.tags-panel__sort {
    flex: 0 0 140px;
}

/* 搜索与排序靠左，导入导出与新建靠右，中间留弹性空白。 */
.tags-panel__spacer {
    flex: 1 1 auto;
}

.tags-panel__total {
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: 18px;
    font-variant-numeric: tabular-nums;
}

.tags-panel__hint {
    margin: 0;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

.tags-panel__io-status {
    margin: 0;
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

/* 导入文件列表：高度受限，避免长目录把对话框撑出屏幕。 */
.tag-import__files {
    display: flex;
    max-height: 200px;
    flex-direction: column;
    gap: var(--px-space-2);
    margin: 0;
    padding: 0;
    overflow-y: auto;
    list-style: none;
}

.tag-import__file {
    display: flex;
    width: 100%;
    align-items: center;
    justify-content: space-between;
    gap: var(--px-space-8);
    padding: var(--px-space-4) var(--px-space-8);
    border: 1px solid transparent;
    border-radius: var(--px-radius-8);
    background: transparent;
    color: inherit;
    cursor: pointer;
    font: inherit;
    text-align: start;
}

.tag-import__file:hover {
    background: color-mix(in srgb, var(--px-color-text-1) 5%, transparent);
}

/* 选中态只用描边 + 底色，保持扁平。 */
.tag-import__file--on {
    border-color: var(--px-color-border);
    background: var(--px-color-bg-2);
}

.tag-import__name {
    overflow: hidden;
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-12);
    line-height: 18px;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.tag-import__size {
    flex: 0 0 auto;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: 18px;
    font-variant-numeric: tabular-nums;
}

.tag-import__dir {
    display: flex;
    align-items: center;
    gap: var(--px-space-8);
}

.tag-import__path {
    overflow: hidden;
    min-width: 0;
    flex: 1;
    padding: var(--px-space-4) var(--px-space-8);
    border-radius: var(--px-radius-4);
    background: var(--px-color-bg-2);
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    line-height: 18px;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.tag-import__mode {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--px-space-8);
}

.tags-panel__error {
    margin: 0;
    color: var(--px-color-danger-fg);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

.tags-panel__ok {
    margin: 0;
    color: var(--px-color-success-fg);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

.tags-panel__list {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-2);
    margin: 0;
    padding: 0;
    overflow-y: auto;
    list-style: none;
}

.tag-row {
    display: flex;
    align-items: center;
    gap: var(--px-space-8);
    padding: var(--px-space-4) var(--px-space-8);
    border-radius: var(--px-radius-12);
    transition: background var(--px-motion-fast) var(--px-ease-standard);
    user-select: none;
}

.tag-row:hover {
    background: color-mix(in srgb, var(--px-color-text-1) 5%, transparent);
}

.tag-row__dot {
    width: 8px;
    height: 8px;
    flex-shrink: 0;
    border-radius: var(--px-radius-full);
}

.tag-row__name {
    min-width: 0;
    flex: 1;
    overflow: hidden;
    font-size: var(--px-font-size-14);
    line-height: 20px;
    text-overflow: ellipsis;
    white-space: nowrap;
}

/* 行内颜色入口里的色块：没有颜色时用描边占位，避免按钮看起来是空的。 */
.tag-row__swatch {
    display: block;
    width: 14px;
    height: 14px;
    border-radius: var(--px-radius-full);
}

.tag-row__swatch--empty {
    border: 1px dashed var(--px-color-border-strong);
}

.tag-row__count {
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: 18px;
    font-variant-numeric: tabular-nums;
}

.tag-row__actions {
    display: flex;
    flex: 0 0 auto;
    gap: var(--px-space-2);
    opacity: 0;
    transition: opacity var(--px-motion-fast) var(--px-ease-standard);
}

.tag-row:hover .tag-row__actions,
.tag-row:focus-within .tag-row__actions {
    opacity: 1;
}

.tag-form {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-8);
}

.tag-form__hint {
    margin: 0;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

/* 颜色输入行：预览色块与输入框同一行高。 */
.tag-color {
    display: flex;
    align-items: center;
    gap: var(--px-space-8);
}

.tag-color__preview {
    width: 24px;
    height: 24px;
    flex: 0 0 auto;
    border-radius: var(--px-radius-8);
    background: var(--px-color-bg-3);
}

/* 留空表示按名称自动配色，用虚线描边表达「未指定」。 */
.tag-color__preview--empty {
    border: 1px dashed var(--px-color-border-strong);
    background: transparent;
}

.tag-form__hint--error {
    color: var(--px-color-danger-fg);
}

/* 替换模式会清空现有标签与资产绑定，用危险色强调。 */
.tag-form__hint--warn {
    color: var(--px-color-danger-fg);
}

/* 标签云：每枚标签一颗胶囊，整块可点即筛选，悬停才露出编辑动作。 */
.tags-panel__cloud {
    display: flex;
    flex: 1;
    min-height: 0;
    flex-wrap: wrap;
    align-content: flex-start;
    gap: var(--px-space-8);
    padding: var(--px-space-4) var(--px-page-gutter) var(--px-space-16);
    overflow-y: auto;
}

.tags-panel__cloud--virtual {
    display: grid;
    align-content: start;
    grid-auto-rows: 32px;
    gap: var(--px-space-8);
}

.tags-panel__chip {
    max-width: 100%;
    min-width: 0;
    justify-content: flex-start;
}

.tags-panel__spacer {
    grid-column: 1 / -1;
    pointer-events: none;
}

/* 加载更多占满一整行，跟在标签之后而不是另起一栏。 */
.tags-panel__more {
    display: flex;
    flex: 0 0 100%;
    grid-column: 1 / -1;
    justify-content: center;
    padding-block: var(--px-space-8);
}
</style>
