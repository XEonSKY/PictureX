<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { looseAlbumRootPath, type AlbumSummary } from '../contracts'
import PxIcon from '../design-system/components/PxIcon.vue'
import PxIconButton from '../design-system/components/PxIconButton.vue'
import PxPixivLogo from '../design-system/components/PxPixivLogo.vue'
import { carriesFiles, collectDroppedPaths, resolveDroppedPath } from '../util/drop-import'
import { startImport } from '../util/engine'
import { t } from '../util/i18n'
import { hasActiveTask, refreshTaskIndicator } from '../util/task-indicator'
import { pickThumbnailSize, pickThumbUrl, useDevicePixelRatio } from '../util/thumbnail-lod'

const props = withDefaults(
    defineProps<{
        albums: AlbumSummary[]
        /** Increments when higher-resolution covers become available */
        coverRevision?: number
    }>(),
    { coverRevision: 0 },
)

const emit = defineEmits<{
    select: [album: AlbumSummary]
    rename: [album: AlbumSummary]
    remove: [album: AlbumSummary]
    'context-menu': [payload: { album: AlbumSummary; x: number; y: number }]
    /** 拖拽导入的结果文案，由宿主页面用既有提示条展示。 */
    notice: [text: string]
    /** 拖拽导入已提交任务，count 为本次提交的路径条数。 */
    imported: [payload: { album: AlbumSummary; count: number }]
}>()

const devicePixelRatio = useDevicePixelRatio()

/** Preferred cover tier for the current DPI. */
const coverSize = computed(() => pickThumbnailSize(devicePixelRatio.value, 320))

/**
 * Forward a right-click on an album card.
 *
 * @param album Album summary
 * @param event Mouse event
 * @returns Nothing
 */
function onContextMenu(album: AlbumSummary, event: MouseEvent): void {
    emit('context-menu', { album, x: event.clientX, y: event.clientY })
}

const statusIcons = {
    offline: 'unlink',
    readonly: 'lock',
    error: 'warning',
} as const

/**
 * Pick an icon for a non-online album status.
 *
 * @param status Album status
 * @returns Icon name
 */
function statusIcon(status: AlbumSummary['status']): 'unlink' | 'lock' | 'warning' {
    if (status === 'offline' || status === 'readonly') {
        return statusIcons[status]
    }
    return statusIcons.error
}

/**
 * 是否为散装媒体逻辑相册：占位根目录与契约共用同一个常量。
 *
 * @param album Album summary
 * @returns 是逻辑相册时为 true
 */
function isLooseAlbum(album: AlbumSummary): boolean {
    return album.kind === 'linked' && album.rootPath === looseAlbumRootPath
}

/**
 * 空封面用的图标：逻辑相册用图片，其余用文件夹。
 *
 * @param album Album summary
 * @returns Icon name
 */
function emptyIcon(album: AlbumSummary): 'picture' | 'album' {
    return isLooseAlbum(album) ? 'picture' : 'album'
}

/**
 * 关联类相册的形态标签；相册包没有标签。
 *
 * @param album Album summary
 * @returns Badge text, null when the album is a package
 */
function kindBadge(album: AlbumSummary): string | null {
    if (album.kind !== 'linked') {
        return null
    }
    return isLooseAlbum(album) ? t('album.kindLoose') : t('album.kindLinked')
}

/**
 * Resolve a cover URL for the preferred tier and reload revision.
 *
 * @param album Album summary
 * @returns Signed cover URL
 */
function coverSrc(album: AlbumSummary): string | null {
    const url = pickThumbUrl(
        { thumbUrl: album.coverUrl, thumbUrls: album.coverUrls ?? null },
        coverSize.value,
    )
    if (!url) {
        return null
    }
    return props.coverRevision > 0 ? `${url}&v=${String(props.coverRevision)}` : url
}

/** 已解码完成的封面：加载后才播放进入动画，避免解码期间先闪一下。 */
const loadedCovers = ref<Set<number>>(new Set())

/**
 * 标记封面解码完成。
 *
 * @param albumId 相册 ID
 * @returns 无
 */
function markCoverLoaded(albumId: number): void {
    if (loadedCovers.value.has(albumId)) {
        return
    }
    const next = new Set(loadedCovers.value)
    next.add(albumId)
    loadedCovers.value = next
}

/** 每个卡片当前的拖拽进入深度：dragenter/dragleave 会在子元素之间成对触发，只看计数才不会误灭高亮。 */
const dragDepthByAlbum = new Map<number, number>()

/** 当前高亮的相册卡片 ID；拖拽悬停期间最多只有一张卡片处于投放态。 */
const dragOverAlbumId = ref<number | null>(null)

/**
 * 清理单个卡片的拖拽状态。
 *
 * @param albumId 相册 ID
 * @returns 无
 */
function clearDragState(albumId: number): void {
    dragDepthByAlbum.delete(albumId)
    if (dragOverAlbumId.value === albumId) {
        dragOverAlbumId.value = null
    }
}

/**
 * 拖拽进入卡片：阻止默认行为并把该卡片标记为投放目标。
 *
 * @param album 目标相册
 * @param event 拖拽事件
 * @returns 无
 */
function onCardDragEnter(album: AlbumSummary, event: DragEvent): void {
    if (!carriesFiles(event.dataTransfer)) {
        return
    }
    event.preventDefault()
    dragDepthByAlbum.set(album.id, (dragDepthByAlbum.get(album.id) ?? 0) + 1)
    dragOverAlbumId.value = album.id
}

/**
 * 拖拽在卡片上方移动：持续阻止默认行为，否则浏览器不会派发 drop。
 *
 * @param album 目标相册
 * @param event 拖拽事件
 * @returns 无
 */
function onCardDragOver(album: AlbumSummary, event: DragEvent): void {
    if (!carriesFiles(event.dataTransfer)) {
        return
    }
    event.preventDefault()
    if (event.dataTransfer) {
        event.dataTransfer.dropEffect = 'copy'
    }
    dragOverAlbumId.value = album.id
}

/**
 * 拖拽离开卡片：计数归零且指针确实移到卡片外时才取消高亮。
 *
 * @param album 目标相册
 * @param event 拖拽事件
 * @returns 无
 */
function onCardDragLeave(album: AlbumSummary, event: DragEvent): void {
    const current = event.currentTarget as HTMLElement | null
    const next = event.relatedTarget as Node | null
    if (current && next && current.contains(next)) {
        return
    }
    const depth = (dragDepthByAlbum.get(album.id) ?? 0) - 1
    if (depth > 0) {
        dragDepthByAlbum.set(album.id, depth)
        return
    }
    clearDragState(album.id)
}

/**
 * 投放：收集真实路径后启动**一个**导入任务，并回报提示文案。
 *
 * 只建一个任务的原因：同一相册同时只允许一个导入任务，逐条并发请求会撞相册锁。
 * 目录与文件路径整条交给引擎扫描（引擎同时支持目录根与文件根），渲染层不展开。
 *
 * @param album 目标相册
 * @param event 拖拽事件
 * @returns 无
 */
async function onCardDrop(album: AlbumSummary, event: DragEvent): Promise<void> {
    event.preventDefault()
    clearDragState(album.id)
    const { paths } = collectDroppedPaths(
        event.dataTransfer ?? { files: [] as File[] },
        resolveDroppedPath,
    )
    if (paths.length === 0) {
        emit('notice', t('album.dropFailed'))
        return
    }
    if (hasActiveTask('import', album.id)) {
        return
    }
    const [first, ...rest] = paths
    try {
        await startImport(album.id, first as string, rest)
        await refreshTaskIndicator()
    } catch (error) {
        emit('notice', error instanceof Error ? error.message : t('common.error'))
        return
    }
    emit('imported', { album, count: paths.length })
    emit('notice', t('album.dropQueued', { count: paths.length }))
}

/**
 * 清理所有卡片的拖拽状态。
 *
 * 拖拽在卡片之外结束（例如拖出窗口、按 Esc 取消）时浏览器不一定补发配对的 dragleave，
 * 这里作为兜底，避免高亮残留。
 *
 * @returns 无
 */
function resetAllDragStates(): void {
    dragDepthByAlbum.clear()
    dragOverAlbumId.value = null
}

onMounted(() => {
    window.addEventListener('drop', resetAllDragStates)
    window.addEventListener('dragend', resetAllDragStates)
})

onBeforeUnmount(() => {
    window.removeEventListener('drop', resetAllDragStates)
    window.removeEventListener('dragend', resetAllDragStates)
    resetAllDragStates()
})
</script>

<template>
    <div class="album-grid">
        <!-- 卡片是独立拖放目标：.stop 阻止窗口级投放层另开查看器；data-px-drop-import 让全局拖入层在卡片上方不弹提示、不接管投放。 -->
        <div
            v-for="album in props.albums"
            :key="album.id"
            class="album-card"
            data-px-drop-import="true"
            :class="{
                'album-card--offline': album.status === 'offline',
                'album-card--drop': dragOverAlbumId === album.id,
            }"
            role="button"
            tabindex="0"
            :title="t('album.dropHint', { name: album.name })"
            @click="emit('select', album)"
            @keydown.enter="emit('select', album)"
            @contextmenu.prevent="onContextMenu(album, $event)"
            @dragenter="onCardDragEnter(album, $event)"
            @dragover="onCardDragOver(album, $event)"
            @dragleave="onCardDragLeave(album, $event)"
            @drop.stop.prevent="onCardDrop(album, $event)"
        >
            <!-- 封面：有图时铺满，没有图时给一块素色底 + 图标，不用渐变充数。 -->
            <span class="album-card__cover" aria-hidden="true">
                <img
                    v-if="album.coverUrl"
                    class="album-card__cover-img"
                    :class="{ 'album-card__cover-img--in': loadedCovers.has(album.id) }"
                    :src="coverSrc(album) ?? undefined"
                    alt=""
                    loading="lazy"
                    decoding="async"
                    draggable="false"
                    @load="markCoverLoaded(album.id)"
                />
                <span v-else class="album-card__cover-empty">
                    <PxIcon :name="emptyIcon(album)" :size="24" />
                </span>

                <span
                    v-if="album.status !== 'online'"
                    class="album-card__status"
                    :class="`album-card__status--${album.status}`"
                    :title="t(`album.status.${album.status}Hint`)"
                >
                    <PxIcon :name="statusIcon(album.status)" :size="12" />
                    {{ t(`album.status.${album.status}`) }}
                </span>

                <span v-if="album.remote === true" class="album-card__remote" title="Pixiv">
                    <PxPixivLogo :size="14" />
                </span>
            </span>

            <span class="album-card__meta">
                <span class="album-card__title">
                    <span class="album-card__name">{{ album.name }}</span>
                    <span v-if="kindBadge(album)" class="album-card__badge">
                        {{ kindBadge(album) }}
                    </span>
                </span>
                <span class="album-card__count">
                    {{
                        t('album.mediaCount', {
                            images: album.imageCount,
                            videos: album.videoCount,
                        })
                    }}
                </span>
            </span>

            <!-- 拖拽悬停提示：平铺半透明底色 + 虚线描边，不加投影。 -->
            <span v-if="dragOverAlbumId === album.id" class="album-card__drop" aria-hidden="true">
                {{ t('album.dropRelease') }}
            </span>
            <span class="album-card__actions">
                <PxIconButton
                    class="album-card__action"
                    type="text"
                    :label="t('album.rename')"
                    placement="bottom"
                    @click.stop="emit('rename', album)"
                >
                    <PxIcon name="edit" :size="14" />
                </PxIconButton>
                <PxIconButton
                    class="album-card__action album-card__action--danger"
                    type="text"
                    :label="t('album.remove')"
                    placement="bottom"
                    @click.stop="emit('remove', album)"
                >
                    <PxIcon name="trash" :size="14" />
                </PxIconButton>
            </span>
        </div>
    </div>
</template>

<style scoped>
.album-grid {
    display: grid;
    align-content: start;
    grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
    gap: var(--px-space-16);
    padding: 0 var(--px-page-gutter) var(--px-page-gutter);
}

/* 封面满幅卡片：描边与圆角只包一层，信息区用内边距落位，观感与图库瓦片一致。 */
.album-card {
    position: relative;
    display: flex;
    height: 100%;
    min-width: 0;
    flex-direction: column;
    overflow: hidden;
    /* 外壳需要染色时由 `--album-card-*` 覆盖；默认仍是普通卡片材质。 */
    border: 1px solid var(--album-card-hairline, var(--px-color-border-subtle));
    border-radius: var(--px-radius-16);
    background: var(--album-card-surface, var(--px-color-bg-1));
    color: var(--px-color-text-1);
    text-align: start;
    cursor: pointer;
    transition:
        border-color var(--px-motion-fast) var(--px-ease-standard),
        background var(--px-motion-fast) var(--px-ease-standard);
}

.album-card:hover {
    border-color: color-mix(in srgb, var(--px-color-brand) 28%, var(--px-material-hairline));
    background: color-mix(in srgb, var(--px-color-brand) 3%, var(--px-color-bg-1));
}

.album-card:focus-visible {
    outline: none;
    box-shadow: var(--px-focus-ring);
}

/* 投放态：只换描边与底色明度，不加投影，与既有悬浮态同一套 Token。 */
.album-card--drop,
.album-card--drop:hover {
    border-color: var(--px-color-brand);
    background: color-mix(in srgb, var(--px-color-brand) 8%, var(--px-color-bg-1));
}

.album-card__drop {
    position: absolute;
    inset: 0;
    z-index: 2;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: var(--px-space-8);
    border: 2px dashed var(--px-color-brand);
    border-radius: var(--px-radius-16);
    background: color-mix(in srgb, var(--px-color-brand) 14%, transparent);
    color: var(--px-color-brand);
    font-size: var(--px-font-size-12);
    line-height: 18px;
    font-weight: 500;
    text-align: center;
    pointer-events: none;
}

/* 封面固定 4:3：一排卡片高度一致，网格不会因为有没有封面而参差。 */
.album-card__cover {
    position: relative;
    display: block;
    aspect-ratio: 4 / 3;
    overflow: hidden;
    background: var(--px-color-bg-2);
}

.album-card__cover-img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    opacity: 0;
    transition: transform var(--px-motion-slow) var(--px-ease-emphasized);
}

/* 解码完成后再淡入：先亮出底层素色，避免图片从上到下刷出来。 */
.album-card__cover-img--in {
    opacity: 1;
    animation: px-album-cover-in var(--px-motion-slow) var(--px-ease-emphasized) both;
}

.album-card:hover .album-card__cover-img {
    transform: scale(1.03);
}

/*
 * 空封面：一块素色底加一个居中图标，不铺渐变、不放色块。
 * 底色比卡片低一层，读起来是「这里还没有封面」而不是一张怪异的色卡。
 */
.album-card__cover-empty {
    display: flex;
    width: 100%;
    height: 100%;
    align-items: center;
    justify-content: center;
    color: var(--px-color-text-4);
}

.album-card--offline .album-card__cover,
.album-card--offline .album-card__meta {
    opacity: 0.55;
}

/* 状态角标：左上角，只有非在线状态才出现。 */
.album-card__status {
    position: absolute;
    top: var(--px-space-8);
    left: var(--px-space-8);
    display: inline-flex;
    align-items: center;
    gap: var(--px-space-4);
    padding: 2px var(--px-space-8);
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-full);
    background: color-mix(in srgb, var(--px-color-bg-1) 92%, transparent);
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

.album-card__status--offline {
    color: var(--px-color-text-3);
}

.album-card__status--readonly {
    color: var(--px-color-warning-fg);
}

.album-card__status--error {
    color: var(--px-color-danger-fg);
}

/* Pixiv 标识：右上角常显，不和任何按钮抢位置。 */
.album-card__remote {
    position: absolute;
    top: var(--px-space-8);
    right: var(--px-space-8);
    display: inline-flex;
    align-items: center;
    padding: 3px;
    border-radius: var(--px-radius-full);
    background: color-mix(in srgb, var(--px-color-bg-1) 92%, transparent);
    color: var(--px-color-pixiv-brand);
}

.album-card__meta {
    display: flex;
    min-width: 0;
    flex: 1;
    flex-direction: column;
    justify-content: space-between;
    gap: var(--px-space-2);
    padding: var(--px-space-12) var(--px-space-12) var(--px-space-12);
}

.album-card__title {
    display: flex;
    min-width: 0;
    align-items: center;
    gap: var(--px-space-8);
}

.album-card__name {
    overflow: hidden;
    min-width: 0;
    flex: 1 1 auto;
    font-size: var(--px-font-size-14);
    line-height: 20px;
    font-weight: 500;
    text-overflow: ellipsis;
    white-space: nowrap;
}

/* 形态标签：常显的小字，替代原来浮在封面上的图标。 */
.album-card__badge {
    flex: 0 0 auto;
    padding: 0 var(--px-space-8);
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-4);
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: 16px;
}

/* 计数固定单行：数字位数变化时不能换行，否则同一行卡片高度会参差。 */
.album-card__count {
    overflow: hidden;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: 18px;
    text-overflow: ellipsis;
    white-space: nowrap;
}

/* 重命名 / 移除：悬停或聚焦时浮在封面右上角。 */
.album-card__actions {
    position: absolute;
    top: var(--px-space-8);
    right: var(--px-space-8);
    display: flex;
    gap: var(--px-space-4);
    opacity: 0;
    transition: opacity var(--px-motion-fast) var(--px-ease-standard);
}

.album-card:hover .album-card__actions,
.album-card:focus-within .album-card__actions {
    opacity: 1;
}

/* 操作出现时把 Pixiv 标识收起来，避免两层角标叠在一起。 */
.album-card:hover .album-card__remote,
.album-card:focus-within .album-card__remote {
    opacity: 0;
}

.album-card__action {
    display: inline-flex;
    width: var(--px-control-h-sm);
    height: var(--px-control-h-sm);
    align-items: center;
    justify-content: center;
    border: 0;
    border-radius: var(--px-radius-8);
    background: color-mix(in srgb, var(--px-color-bg-1) 88%, transparent);
    color: var(--px-color-text-2);
    cursor: pointer;
    backdrop-filter: blur(var(--px-media-blur-thin));
}

.album-card__action:hover {
    border: 0;
    background: color-mix(in srgb, var(--px-color-bg-1) 92%, transparent);
    color: var(--px-color-text-1);
}

.album-card__action--danger:hover {
    border: 0;
    background: color-mix(in srgb, var(--px-color-bg-1) 92%, transparent);
    color: var(--px-color-danger-fg);
}

.album-card__action:focus-visible {
    outline: 2px solid var(--px-color-brand);
    outline-offset: -2px;
}

@media (min-width: 840px) {
    .album-grid {
        grid-template-columns: repeat(auto-fill, minmax(188px, 1fr));
        gap: var(--px-space-24);
    }
}

@media (min-width: 1440px) {
    .album-grid {
        grid-template-columns: repeat(auto-fill, minmax(228px, 1fr));
    }
}

@keyframes px-album-cover-in {
    from {
        opacity: 0;
        transform: scale(1.02);
    }

    to {
        opacity: 1;
        transform: none;
    }
}

@media (prefers-reduced-motion: reduce) {
    .album-card__cover-img {
        transition: none;
    }

    .album-card__cover-img--in {
        animation: none;
    }

    .album-card:hover .album-card__cover-img {
        transform: none;
    }
}
</style>
