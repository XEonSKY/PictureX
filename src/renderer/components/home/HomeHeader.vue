<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import type { AlbumSummary } from '../../contracts'
import { PxDropdown, PxIcon, PxIconButton, PxInput } from '../../design-system'
import type { AlbumListDirection, AlbumListSort } from '../../util/api/albums'
import { t } from '../../util/i18n'
import { matchedPixivAlbumBadges } from '../../pixiv/module'
import type { AlbumTab } from './types'

/** 关键词输入防抖时长，单位毫秒。 */
const DEBOUNCE_MS = 250

/** 组件属性。 */
const props = withDefaults(
    defineProps<{
        /** 当前打开的相册；为空表示相册列表页。 */
        activeAlbum: AlbumSummary | null
        /** 当前相册页签。 */
        tab: AlbumTab
        /** 相册总数，用于列表页副标题。 */
        albumCount: number
        /** 是否正在执行 AI 索引。 */
        tagging: boolean
        /** 相册列表当前生效的名称关键词。 */
        albumSearch?: string
        /** 相册列表当前生效的排序字段。 */
        albumSort?: AlbumListSort
        /** 相册列表当前生效的排序方向。 */
        albumDirection?: AlbumListDirection
    }>(),
    { albumSearch: '', albumSort: 'updated', albumDirection: 'desc' },
)

const emit = defineEmits<{
    /** 返回相册列表。 */
    home: []
    /** 打开新建相册对话框。 */
    create: [mode: 'owned' | 'linked']
    /** 打开导出对话框。 */
    export: []
    /** 选择导入来源：文件夹或单个文件。 */
    import: [mode: 'files' | 'folder']
    /** 对当前相册执行 AI 索引。 */
    tag: []
    /** 关键词防抖结束、回车或清空后请求重新检索。 */
    search: [value: string]
    /** 排序字段或方向变化。 */
    'sort-change': [value: { sort: AlbumListSort; direction: AlbumListDirection }]
}>()

/** 相册没有媒体时禁用导出。 */
const exportingDisabled = computed(() => (props.activeAlbum?.assetCount ?? 0) === 0)

/** 相册封面地址；没有封面时页头显示占位图标。 */
const coverUrl = computed<string | null>(() => props.activeAlbum?.coverUrl ?? null)

/** 右侧「更多」菜单：导出与自动整理收在此处，导入提升为页头主操作。 */
const moreItems = computed(() => [
    {
        key: 'export',
        label: t('export.title'),
        disabled: exportingDisabled.value,
        icon: 'upload',
    },
    {
        key: 'tag',
        label: props.tagging ? t('ai.tagging') : t('ai.tag'),
        disabled: props.tagging,
        icon: 'sparkle',
    },
])

/** 导入入口菜单：选文件夹整目录导入，或选一个/多个文件。 */
const importItems = computed(() => [
    { key: 'folder', label: t('import.folder'), icon: 'folder' as const },
    { key: 'files', label: t('import.files'), icon: 'picture' as const },
])

/**
 * 处理导入来源选择。
 *
 * @param key 菜单项键名
 * @returns 无
 */
function onImportSelect(key: string): void {
    emit('import', key === 'folder' ? 'folder' : 'files')
}

/** 新建入口菜单：分开「新建相册」与「关联文件夹」两条路径。 */
const createItems = computed(() => [
    { key: 'owned', label: t('album.create'), icon: 'plus' as const },
    { key: 'linked', label: t('album.linkFolder'), icon: 'link' as const },
])

/**
 * 处理新建入口选择。
 *
 * @param key 菜单项键名
 * @returns 无
 */
function onCreateSelect(key: string): void {
    emit('create', key === 'linked' ? 'linked' : 'owned')
}

/**
 * 处理「更多」菜单选择。
 *
 * @param key 菜单项键名
 * @returns 无
 */
function onMoreSelect(key: string): void {
    if (key === 'export') {
        emit('export')
        return
    }
    if (key === 'tag') {
        emit('tag')
    }
}

/**
 * 每种排序字段的自然方向：名称按字典序正序，其余都是「最近/最多」优先倒序。
 */
const naturalDirection: Record<AlbumListSort, AlbumListDirection> = {
    updated: 'desc',
    name: 'asc',
    created: 'desc',
    assets: 'desc',
}

/**
 * 排序菜单：字段与方向合在一个下拉里，选中项打勾，避免一排常驻控件。
 */
const sortItems = computed(() => [
    {
        key: 'updated',
        label: t('albums.sort.updated'),
        icon: 'recent',
        checked: props.albumSort === 'updated',
    },
    {
        key: 'name',
        label: t('albums.sort.name'),
        icon: 'sort',
        checked: props.albumSort === 'name',
    },
    {
        key: 'created',
        label: t('albums.sort.created'),
        icon: 'recent',
        checked: props.albumSort === 'created',
    },
    {
        key: 'assets',
        label: t('albums.sort.assets'),
        icon: 'picture',
        checked: props.albumSort === 'assets',
    },
    { key: 'order-sep', label: '', separator: true },
    {
        key: 'asc',
        label: t('toolbar.order.asc'),
        icon: 'arrow-up',
        checked: props.albumDirection === 'asc',
    },
    {
        key: 'desc',
        label: t('toolbar.order.desc'),
        icon: 'arrow-down',
        checked: props.albumDirection === 'desc',
    },
])

/**
 * 处理排序菜单选择：方向项直接切换，其余按字段切换并回到自然方向。
 *
 * @param key 菜单项键名
 * @returns 无
 */
function onSortSelect(key: string): void {
    if (key === 'asc' || key === 'desc') {
        setDirection(key)
        return
    }
    onSortChange(key)
}

/** 搜索框里的原始文本：与页面生效值分开，输入过程中不打断列表渲染。 */
const searchDraft = ref<string>(props.albumSearch)

/** 关键词输入框实例，供快捷键聚焦。 */
const searchInputRef = ref<InstanceType<typeof PxInput> | null>(null)

/** 待触发的防抖定时器。 */
let searchTimer: number | undefined

/**
 * 取消待触发的防抖定时器。
 *
 * @returns 无
 */
function clearTimer(): void {
    if (searchTimer !== undefined) {
        window.clearTimeout(searchTimer)
        searchTimer = undefined
    }
}

/**
 * 立即发出当前关键词并取消待触发的防抖。
 *
 * @param value 待检索的关键词，缺省取输入框当前文本
 * @returns 无
 */
function flushSearch(value: string = searchDraft.value): void {
    clearTimer()
    emit('search', value.trim())
}

/**
 * 处理关键词输入：同步草稿并做 250ms 防抖检索。
 *
 * @param value 输入框原始文本
 * @returns 无
 */
function onKeywordInput(value: string): void {
    searchDraft.value = value
    clearTimer()
    searchTimer = window.setTimeout(() => {
        searchTimer = undefined
        flushSearch()
    }, DEBOUNCE_MS)
}

/**
 * 清空关键词并立即恢复完整相册列表。
 *
 * @returns 无
 */
function clearSearch(): void {
    searchDraft.value = ''
    flushSearch('')
}

/**
 * 切换排序字段，并回到该字段的自然方向。
 *
 * @param value 下拉框抛出的原始值
 * @returns 无
 */
function onSortChange(value: string): void {
    if (value !== 'updated' && value !== 'name' && value !== 'created' && value !== 'assets') {
        return
    }
    emit('sort-change', { sort: value, direction: naturalDirection[value] })
}

/**
 * 设置排序方向。
 *
 * @param next 目标方向
 * @returns 无
 */
function setDirection(next: AlbumListDirection): void {
    if (next === props.albumDirection) {
        return
    }
    emit('sort-change', { sort: props.albumSort, direction: next })
}

// 页面侧清空或回填关键词时同步草稿，避免两处显示不一致。
watch(
    () => props.albumSearch,
    (value) => {
        if (value !== searchDraft.value.trim()) {
            searchDraft.value = value
        }
    },
)

onBeforeUnmount(() => {
    clearTimer()
})

defineExpose({
    /**
     * 聚焦列表页的相册搜索框。
     *
     * @returns 无
     */
    focusSearch: (): void => {
        searchInputRef.value?.focus()
    },
})
</script>

<template>
    <header class="px-page-header home__header" :class="{ 'home__header--album': activeAlbum }">
        <div class="home__leading">
            <PxIconButton
                v-if="activeAlbum"
                class="home__back"
                type="text"
                :label="t('common.back')"
                @click="emit('home')"
            >
                <PxIcon name="chevron-left" :size="20" />
            </PxIconButton>
            <!-- 相册页头带封面缩略图，给详情页一个明确的视觉锚点。 -->
            <span v-if="activeAlbum" class="home__album-cover" aria-hidden="true">
                <img
                    v-if="coverUrl"
                    class="home__album-cover-img"
                    :src="coverUrl"
                    alt=""
                    draggable="false"
                />
                <PxIcon v-else name="album" :size="20" />
            </span>
            <div class="px-page-titles">
                <h1 class="px-page-title">
                    {{ activeAlbum?.name ?? t('home.title') }}
                </h1>
                <p class="px-page-subtitle">
                    {{
                        activeAlbum
                            ? t('album.mediaCount', {
                                  images: activeAlbum.imageCount,
                                  videos: activeAlbum.videoCount,
                              })
                            : t('home.subtitle', { count: albumCount })
                    }}
                    <span
                        v-if="activeAlbum?.remote === true && activeAlbum.status !== 'online'"
                        class="home__status"
                        :class="`home__status--${activeAlbum.status}`"
                    >
                        {{ t(`album.status.${activeAlbum.status}`) }}
                    </span>
                    <span
                        v-for="badge in activeAlbum ? matchedPixivAlbumBadges(activeAlbum) : []"
                        :key="badge.key"
                        class="home__status"
                        :class="`home__status--${badge.key}`"
                    >
                        {{ t(badge.labelKey) }}
                    </span>
                </p>
            </div>
        </div>
        <div class="px-page-actions">
            <PxDropdown v-if="!activeAlbum" :items="createItems" @select="onCreateSelect">
                <PxIconButton :label="t('album.createOrLink')" :tooltip="false">
                    <PxIcon name="plus" :size="16" />
                </PxIconButton>
            </PxDropdown>
            <!-- 导入：纯图标按钮，点击后选择「文件夹」或「文件」。 -->
            <PxDropdown
                v-if="activeAlbum"
                :items="importItems"
                placement="bottomRight"
                @select="onImportSelect"
            >
                <PxIconButton :label="t('import.title')" :tooltip="false">
                    <PxIcon name="download" :size="16" />
                </PxIconButton>
            </PxDropdown>
            <slot name="album-switch" />
            <PxDropdown v-if="activeAlbum" :items="moreItems" @select="onMoreSelect">
                <PxIconButton :label="t('common.more')" :tooltip="false">
                    <PxIcon name="more" :size="16" />
                </PxIconButton>
            </PxDropdown>
            <!-- 相册的媒体工具栏由页面注入，位置固定在「更多」右侧。 -->
            <slot name="album-tools" />
        </div>

        <!-- 列表页筛选行：搜索、排序字段与方向。 -->
        <div v-if="!activeAlbum" class="home__list-controls">
            <div class="home__search">
                <PxInput
                    ref="searchInputRef"
                    class="home__search-input"
                    size="small"
                    :model-value="searchDraft"
                    :placeholder="t('albums.search')"
                    @update:model-value="onKeywordInput"
                    @keydown.enter="flushSearch()"
                    @keydown.esc="clearSearch"
                />
                <PxIconButton
                    v-if="searchDraft !== ''"
                    class="home__search-clear"
                    type="text"
                    size="small"
                    :label="t('common.close')"
                    placement="bottom"
                    @click="clearSearch"
                >
                    <PxIcon name="close" :size="14" />
                </PxIconButton>
            </div>
            <div class="home__sort-entry">
                <PxDropdown :items="sortItems" placement="bottomRight" @select="onSortSelect">
                    <PxIconButton type="text" :label="t('albums.sort')" :tooltip="false">
                        <PxIcon name="sort" :size="16" />
                    </PxIconButton>
                </PxDropdown>
            </div>
        </div>
    </header>
</template>

<style scoped>
.home__header {
    align-items: center;
    gap: var(--px-space-16);
}

.home__leading {
    display: flex;
    min-width: 0;
    flex: 1 1 auto;
    align-items: center;
    gap: var(--px-space-8);
}

.home__leading .px-page-titles {
    flex: 1 1 auto;
    min-width: 0;
}

.home__back {
    flex: 0 0 auto;
    margin-inline-start: calc(var(--px-space-8) * -1);
    /* 返回键只保留符号：透明底、无边框，与设置返回一致。 */
    border: 0;
    background: transparent;
}

/* 相册页头封面：与标题同高，圆角与卡片一致。 */
.home__album-cover {
    display: flex;
    width: 44px;
    height: 44px;
    flex: 0 0 auto;
    align-items: center;
    justify-content: center;
    overflow: hidden;
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-12);
    background: var(--px-color-bg-2);
    color: var(--px-color-text-3);
}

.home__album-cover-img {
    width: 100%;
    height: 100%;
    object-fit: cover;
}

/* 相册详情标题比列表页略收一档，给页头留出呼吸感。 */
.home__header--album .px-page-title {
    font-size: var(--px-font-size-22);
    letter-spacing: var(--px-tracking-tight);
    line-height: var(--px-line-height-tight);
}

/* 窄屏：标题与工具按钮压成一行，副标题让位。 */
@media (max-width: 599px) {
    .home__header {
        flex-wrap: nowrap;
        gap: var(--px-space-8);
    }

    .home__header .px-page-subtitle {
        display: none;
    }

    .home__header .px-page-actions {
        width: auto;
        flex: 0 0 auto;
        flex-wrap: nowrap;
        gap: var(--px-space-8);
    }

    .home__back {
        margin-inline-start: 0;
    }

    .home__album-cover {
        width: 36px;
        height: 36px;
        border-radius: var(--px-radius-8);
    }
}

.home__header .px-page-actions {
    gap: var(--px-space-12);
}

.home__status {
    display: inline-flex;
    align-items: center;
    margin-inline-start: var(--px-space-8);
    padding: 0 var(--px-space-8);
    border-radius: var(--px-radius-full);
    background: var(--px-color-bg-2);
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    line-height: 20px;
    vertical-align: middle;
}

.home__status--readonly {
    color: var(--px-color-warning-fg);
}

.home__status--error {
    color: var(--px-color-danger-fg);
}

/* 筛选行独占整行，窄窗口下折成两段：搜索在上、排序在下。 */
.home__list-controls {
    display: flex;
    flex: 1 1 100%;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--px-space-12);
}

/* 搜索框自适应剩余宽度，上限防止宽屏下拉成一条长条。 */
.home__search {
    position: relative;
    display: flex;
    min-width: 0;
    flex: 1 1 220px;
    max-width: 420px;
    align-items: center;
}

.home__search-input {
    width: 100%;
}

/* 清空按钮浮在输入框右端，文字区留出与按钮等宽的内边距。 */
.home__search :deep(.ant-input) {
    padding-inline-end: var(--px-space-24);
}

.home__search-clear {
    position: absolute;
    inset-block-start: 50%;
    inset-inline-end: var(--px-space-2);
    transform: translateY(-50%);
}

/* 排序入口贴到行尾，与左侧搜索框拉开距离。 */
.home__sort-entry {
    margin-inline-start: auto;
}
</style>
