<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { PxIcon, PxSelectMark } from '@xeonsky/app-ui'
import PixivRemoteThumb from './PixivRemoteThumb.vue'
import type { PixivCardItem } from './pixiv-card'
import { warmPixivCover } from './pixiv-local-covers'
import { observeOnce } from './use-pixiv-thumb'
import type { AssetLayout } from '@picturex/renderer/lib/asset-layout'
import { t } from '@picturex/renderer/lib/i18n'
import { usePreferences } from '@picturex/renderer/lib/preferences'

/**
 * 作品卡片：本地库、作者页、标签页、在线列表共用。
 *
 * 整卡点击交给一个铺满卡片的按钮，复选框浮在按钮之上，
 * 因此不会出现按钮嵌套；三种布局只改排布方向与缩略图尺寸。
 */
const props = withDefaults(
    defineProps<{
        /** 卡片数据 */
        item: PixivCardItem
        /** 当前布局 */
        layout: AssetLayout
        /** 是否显示多选复选框（在线列表） */
        selectable?: boolean
        /** 当前是否被选中 */
        selected?: boolean
        /** 是否显示右上角快捷收藏/下载 */
        quickActions?: boolean
        /** 快捷动作里是否提供下载（本地作品为 false） */
        canDownload?: boolean
        /** 是否参与网格键盘导航（漫游焦点） */
        focusable?: boolean
        /** 是否当前持有漫游焦点 */
        focused?: boolean
        /** 在列表中的下标，供漫游焦点定位 */
        gridIndex?: number
        /** 矩阵模式只显示封面图组，不显示标题/作者详情 */
        tileOnly?: boolean
        /** 紧凑列表：单行标题、隐藏标签与进度，适配相册 48px 行高 */
        compact?: boolean
    }>(),
    {
        selectable: false,
        selected: false,
        quickActions: false,
        canDownload: true,
        focusable: false,
        focused: false,
        gridIndex: -1,
        tileOnly: false,
        compact: false,
    },
)

/** 组件事件。 */
const emit = defineEmits<{
    /** 点击卡片 */
    select: [item: PixivCardItem]
    /** 切换选中状态 */
    'toggle-select': [item: PixivCardItem, shiftKey: boolean]
    /** 快捷收藏/取消收藏 */
    bookmark: [item: PixivCardItem]
    /** 快捷下载 */
    download: [item: PixivCardItem]
    /** 卡片获得焦点（漫游焦点同步下标） */
    focused: []
    /** 右键菜单：携带原始事件与作品 */
    'context-menu': [event: MouseEvent, item: PixivCardItem]
}>()

/**
 * 转发右键菜单。
 *
 * @param event 鼠标事件
 * @returns 无
 */
function onContextMenu(event: MouseEvent): void {
    emit('context-menu', event, props.item)
}

/**
 * 勾选控件：把 Shift 一并交给列表，用于区间连选。
 *
 * @param event 鼠标事件（键盘激活也会派发 click）
 * @returns 无
 */
function onToggleClick(event: MouseEvent): void {
    emit('toggle-select', props.item, event.shiftKey)
}

/** 卡片上最多直接展示的标签数，其余收进「+n」。 */
const visibleTagCount = 3

/** 卡片上直接展示的标签。 */
const visibleTags = computed<string[]>(() => props.item.tags.slice(0, visibleTagCount))

/** 被收起的标签数量。 */
const extraTagCount = computed<number>(() => Math.max(0, props.item.tags.length - visibleTagCount))

/** 本机是否已登记该作品的页。 */
const hasLocalPages = computed<boolean>(() => props.item.localPages > 0)

/** 是否全部页都已下载到本地。 */
const fullyLocal = computed<boolean>(
    () => props.item.pageCount > 0 && props.item.localPages >= props.item.pageCount,
)

const { pixivBlurSensitive } = usePreferences()

/** 封面是否需要打码：限制级作品 + 设置开启。 */
const blurCover = computed<boolean>(
    () => props.item.xRestrict > 0 && pixivBlurSensitive.value === true,
)

/** 瀑布流与矩阵都只保留画面，文字信息改成悬停浮层。 */
const isMasonry = computed<boolean>(() => props.layout === 'masonry')

/** 是否只显示封面：瀑布流或矩阵图组。 */
const showOverlay = computed<boolean>(() => isMasonry.value || props.tileOnly === true)

/** 卡片根节点：进入视口后才预热本地高清封面。 */
const cardRef = ref<HTMLElement | null>(null)

/** 当前展示的本地封面；预热完成后追加版本号强制重取。 */
const localSrc = ref<string | null>(props.item.coverUrl)

/** 本地封面重取版本号。 */
let localVersion = 0

/** 停止共享视口观察。 */
let stopObserve: (() => void) | null = null

/**
 * 预热本地封面并切换高清地址。
 *
 * 卡片先显示引擎按 1024 签名、但可能就近回退到 256 的图；这里在进入视口后
 * 补齐 1024，再追加版本参数让 <img> 重新取一次，避免长列表一次性解码所有大图。
 *
 * @returns 无
 */
async function ensureSharpCover(): Promise<void> {
    const albumId = props.item.localAlbumId
    const seq = props.item.localSeq
    if (!albumId || seq === null || !props.item.coverUrl) {
        return
    }
    const generated = await warmPixivCover(albumId, seq)
    if (!generated || !props.item.coverUrl) {
        return
    }
    localVersion += 1
    localSrc.value = `${props.item.coverUrl}&v=${String(localVersion)}`
}

/**
 * 开始观察卡片是否进入视口；不支持 IntersectionObserver 时直接预热。
 *
 * @returns 无
 */
function observeCard(): void {
    stopObserve?.()
    stopObserve = null
    const element = cardRef.value
    if (typeof IntersectionObserver !== 'function' || !element) {
        void ensureSharpCover()
        return
    }
    // 所有卡片共用一个观察器：长列表下不再为每张卡各建一个。
    stopObserve = observeOnce(element, () => {
        stopObserve = null
        void ensureSharpCover()
    })
}

// 切换作品时重置本地封面与预热状态。
watch(
    () => props.item.coverUrl,
    (next) => {
        localSrc.value = next
        localVersion = 0
        if (props.compact) {
            return
        }
        if (stopObserve) {
            observeCard()
        }
    },
)

onMounted(() => {
    // 小尺寸矩阵不预热高清封面：一屏上百张时逐个 IntersectionObserver 会成为主要开销。
    if (!props.compact) {
        observeCard()
    }
})

watch(
    () => props.compact,
    (compact) => {
        if (compact) {
            stopObserve?.()
            stopObserve = null
            return
        }
        if (!stopObserve) {
            observeCard()
        }
    },
)

onBeforeUnmount(() => {
    stopObserve?.()
    stopObserve = null
})
</script>

<template>
    <article
        ref="cardRef"
        class="work-card"
        :class="[
            `work-card--${props.layout}`,
            {
                'work-card--tile': props.tileOnly,
                'work-card--compact': props.compact,
                'work-card--missing': props.item.missing,
                'work-card--selected': props.selected,
            },
        ]"
        :tabindex="props.focusable ? (props.focused ? 0 : -1) : undefined"
        :data-grid-index="props.focusable ? props.gridIndex : undefined"
        @focus="emit('focused')"
        @contextmenu.prevent="onContextMenu"
    >
        <span class="work-card__cover" :class="{ 'work-card__cover--blurred': blurCover }">
            <PixivRemoteThumb
                :local-url="localSrc"
                :remote-url="props.item.remoteUrl"
                :label="props.compact ? '' : t('pixiv.card.notDownloaded')"
                usage="thumb"
                :blur="blurCover"
                :retry-label="t('pixiv.thumb.retry')"
            />
            <span class="work-card__badges">
                <span v-if="props.item.pageCount > 1" class="work-card__badge">
                    {{ t('pixiv.card.pages', { count: props.item.pageCount }) }}
                </span>
                <span v-if="props.item.isUgoira" class="work-card__badge work-card__badge--ugoira">
                    {{ t('pixiv.ugoira') }}
                </span>
                <span
                    v-if="props.item.bookmarked"
                    class="work-card__badge work-card__badge--bookmark"
                >
                    <PxIcon name="star-filled" :size="12" />
                </span>
                <span v-if="props.item.missing" class="work-card__badge work-card__badge--missing">
                    {{ t('pixiv.card.missing') }}
                </span>
                <!-- 来源标记：仅在线缓存的与「曾下载但已删除」的作品一眼可辨。 -->
                <span
                    v-if="props.item.localState === 'online'"
                    class="work-card__badge work-card__badge--online"
                >
                    {{ t('pixiv.card.onlineOnly') }}
                </span>
                <span
                    v-else-if="props.item.localState === 'deleted'"
                    class="work-card__badge work-card__badge--deleted"
                >
                    {{ t('pixiv.card.locallyDeleted') }}
                </span>
            </span>
            <!-- 瀑布流：标题与作者沉到封面底部，悬停才浮出，日常只剩画面本身。 -->
            <span v-if="showOverlay" class="work-card__overlay" aria-hidden="true">
                <span class="work-card__overlay-title">{{ props.item.title }}</span>
                <span class="work-card__overlay-author">{{ props.item.userName }}</span>
            </span>
        </span>

        <span class="work-card__body">
            <span class="work-card__title" :title="props.item.title">{{ props.item.title }}</span>
            <span class="work-card__author" :title="props.item.userName">{{
                props.item.userName
            }}</span>
            <span
                v-if="hasLocalPages"
                class="work-card__progress"
                :class="{ 'work-card__progress--complete': fullyLocal }"
            >
                {{
                    t('pixiv.card.progress', {
                        local: props.item.localPages,
                        total: props.item.pageCount,
                    })
                }}
            </span>
            <span v-if="props.item.tags.length > 0" class="work-card__tags">
                <span v-for="tag in visibleTags" :key="tag" class="work-card__tag">{{ tag }}</span>
                <span v-if="extraTagCount > 0" class="work-card__tag work-card__tag--more">
                    {{ t('pixiv.card.moreTags', { count: extraTagCount }) }}
                </span>
            </span>
        </span>

        <!-- 覆盖整卡的点击层：卡片内部因此不再需要可交互元素。 -->
        <button
            type="button"
            class="work-card__hit"
            :aria-label="props.item.title"
            @click="emit('select', props.item)"
        />

        <span v-if="props.quickActions && props.layout !== 'list'" class="work-card__quick">
            <button
                type="button"
                class="work-card__quick-btn"
                :aria-label="
                    props.item.bookmarked ? t('pixiv.bulk.unbookmark') : t('pixiv.bulk.bookmark')
                "
                @click.stop="emit('bookmark', props.item)"
            >
                <PxIcon :name="props.item.bookmarked ? 'star-filled' : 'star'" :size="14" />
            </button>
            <button
                v-if="props.canDownload"
                type="button"
                class="work-card__quick-btn"
                :aria-label="t('pixiv.bulk.downloadOne')"
                @click.stop="emit('download', props.item)"
            >
                <PxIcon name="download" :size="14" />
            </button>
        </span>

        <span v-if="props.selectable" class="work-card__check">
            <PxSelectMark
                :selected="props.selected"
                :label="t('pixiv.online.select')"
                @toggle="onToggleClick"
            />
        </span>
    </article>
</template>

<style scoped>
.work-card {
    position: relative;
    display: flex;
    min-width: 0;
    flex-direction: column;
    gap: var(--px-space-8);
    border-radius: var(--work-card-radius, var(--px-radius-12));
}

/* 敏感封面：模糊与放大都通过变量下发给缩略图组件，父级不再穿透它的内部图片。 */
.work-card__cover--blurred {
    --remote-thumb-blur: var(--px-media-blur-thick);
    --remote-thumb-scale: 1.04;
}

/* 悬停/键盘聚焦时临时看清：只看图的人不需要先改设置。 */
.work-card:hover .work-card__cover--blurred,
.work-card:focus-visible .work-card__cover--blurred {
    --remote-thumb-blur: 0px;
    --remote-thumb-scale: 1;
}

.work-card__cover {
    position: relative;
    display: flex;
    aspect-ratio: 3 / 4;
    align-items: center;
    justify-content: center;
    overflow: hidden;
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--work-card-radius, var(--px-radius-12));
    background: var(--px-color-bg-3);
    transition: border-color var(--px-motion-fast) var(--px-ease-standard);
}

.work-card:hover .work-card__cover {
    border-color: var(--px-color-border);
}

.work-card--selected .work-card__cover {
    border-color: var(--px-color-brand);
    box-shadow: 0 0 0 1px var(--px-color-brand);
}

/* 徽标浮在封面右下角：底衬用材质实底，保证在任何封面上都能读清。 */
.work-card__badges {
    position: absolute;
    right: var(--px-space-8);
    bottom: var(--px-space-8);
    display: flex;
    max-width: calc(100% - var(--px-space-16));
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: var(--px-space-4);
}

.work-card__badge {
    display: inline-flex;
    align-items: center;
    padding: 0 var(--px-space-8);
    border-radius: var(--px-radius-8);
    background: var(--px-material-solid-bg);
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-12);
    font-variant-numeric: tabular-nums;
    line-height: 20px;
}

.work-card__badge--ugoira {
    color: var(--px-color-pixiv-brand);
}

.work-card__badge--bookmark {
    color: var(--px-color-warning-fg);
}

.work-card__badge--missing {
    color: var(--px-color-warning-fg);
}

/* 仅在线：中性提示，不抢主视觉。 */
.work-card__badge--online {
    color: var(--px-color-text-2);
}

/* 曾下载但本地已删除：用危险色提醒「这里点开只有在线内容」。 */
.work-card__badge--deleted {
    color: var(--px-color-danger-fg);
}

.work-card__body {
    display: flex;
    min-width: 0;
    flex-direction: column;
    gap: var(--px-space-4);
}

/* 标题最多两行，超出省略；行高固定，卡片高度不会因标题长度跳动。 */
.work-card__title {
    display: -webkit-box;
    overflow: hidden;
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-14);
    font-weight: var(--px-font-weight-medium);
    line-height: var(--px-line-height-tight);
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
}

.work-card__author {
    overflow: hidden;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.work-card__progress {
    color: var(--px-color-text-4);
    font-size: var(--px-font-size-12);
    font-variant-numeric: tabular-nums;
}

.work-card__progress--complete {
    color: var(--px-color-text-2);
}

.work-card__tags {
    display: flex;
    min-width: 0;
    flex-wrap: wrap;
    gap: var(--px-space-4);
}

.work-card__tag {
    overflow: hidden;
    max-width: 100%;
    padding: 0 var(--px-space-8);
    border-radius: var(--px-radius-8);
    background: var(--px-color-bg-2);
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: 20px;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.work-card__tag--more {
    color: var(--px-color-text-4);
}

/* 点击层铺满卡片，卡片主体保持不可交互，避免按钮嵌套。 */
.work-card__hit {
    position: absolute;
    z-index: 1;
    padding: 0;
    border: 0;
    background: transparent;
    cursor: pointer;
    inset: 0;
}

.work-card__hit:focus-visible {
    border-radius: var(--px-radius-12);
    outline: 2px solid var(--px-color-brand);
    outline-offset: 2px;
}

.work-card__quick {
    position: absolute;
    z-index: 3;
    top: var(--px-space-8);
    right: var(--px-space-8);
    display: flex;
    gap: var(--px-space-4);
    opacity: 0;
    transition: opacity var(--px-motion-fast) var(--px-ease-standard);
}

.work-card:hover .work-card__quick,
.work-card:focus-within .work-card__quick {
    opacity: 1;
}

.work-card__quick-btn {
    display: inline-flex;
    width: 28px;
    height: 28px;
    align-items: center;
    justify-content: center;
    padding: 0;
    border: 1px solid color-mix(in srgb, var(--px-color-text-on-accent) 55%, transparent);
    border-radius: var(--px-radius-full);
    background: color-mix(in srgb, var(--px-color-media-stage-deep) 45%, transparent);
    color: var(--px-color-text-on-accent);
    cursor: pointer;
    backdrop-filter: blur(var(--px-media-blur-thin));
}

.work-card__quick-btn:hover {
    border-color: var(--px-color-brand);
    background: var(--px-color-brand);
}

.work-card__check {
    position: absolute;
    z-index: 2;
    top: var(--px-space-8);
    left: var(--px-space-8);
    display: inline-flex;
}

/* 紧凑列表：与相册详情列表同一行高，只保留封面与单行标题。 */
.work-card--compact.work-card--list {
    gap: var(--px-space-8);
    padding: 4px 8px;
    height: 100%;
}

.work-card--compact.work-card--list .work-card__cover {
    width: 32px;
    flex: 0 0 32px;
    border-radius: var(--px-radius-4);
}

.work-card--compact.work-card--list .work-card__body {
    gap: 0;
}

.work-card--compact.work-card--list .work-card__title {
    font-size: var(--px-font-size-12);
    -webkit-line-clamp: 1;
}

.work-card--compact.work-card--list .work-card__author,
.work-card--compact.work-card--list .work-card__progress,
.work-card--compact.work-card--list .work-card__tags {
    display: none;
}

.work-card--compact.work-card--list .work-card__badges {
    display: none;
}

/* 矩阵图组：整块就是一张方形封面，不承载文字详情。 */
.work-card--tile {
    height: 100%;
    gap: 0;
    overflow: hidden;
    border-radius: var(--px-radius-4);
    background: var(--px-color-bg-3);
}

.work-card--tile .work-card__cover {
    width: 100%;
    height: 100%;
    aspect-ratio: auto;
    border: 0;
    border-radius: 0;
}

.work-card--tile .work-card__body {
    display: none;
}

.work-card--tile .work-card__overlay {
    position: absolute;
    display: flex;
    right: 0;
    bottom: 0;
    left: 0;
    flex-direction: column;
    gap: 2px;
    padding: var(--px-space-24) var(--px-space-8) var(--px-space-8);
    background: linear-gradient(to top, var(--px-color-media-scrim-bottom), transparent);
    color: var(--px-color-media-ink-1);
    opacity: 0;
    pointer-events: none;
    transition: opacity var(--px-motion-fast) var(--px-ease-standard);
}

.work-card--tile:hover .work-card__overlay,
.work-card--tile:focus-within .work-card__overlay {
    opacity: 1;
}

.work-card--tile .work-card__overlay-title {
    overflow: hidden;
    display: -webkit-box;
    font-size: var(--px-font-size-12);
    font-weight: var(--px-font-weight-medium);
    line-height: var(--px-line-height-tight);
    text-overflow: ellipsis;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
}

.work-card--tile .work-card__overlay-author {
    overflow: hidden;
    color: var(--px-color-media-ink-2);
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-tight);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.work-card--tile .work-card__badges {
    top: var(--px-space-8);
    right: var(--px-space-8);
    bottom: auto;
    justify-content: flex-end;
}

.work-card--tile .work-card__check {
    top: var(--px-space-8);
    left: var(--px-space-8);
}

.work-card--tile:hover .work-card__cover {
    border-color: transparent;
}

/* 瀑布流：整块就是一张图，圆角与图库瓦片一致，信息收进悬停浮层。 */
.work-card--masonry {
    height: 100%;
    gap: 0;
    overflow: hidden;
    border-radius: var(--work-card-radius, var(--px-radius-12));
    background: var(--px-color-bg-3);
}

.work-card--masonry .work-card__cover {
    height: 100%;
    aspect-ratio: auto;
    border: 0;
    border-radius: 0;
}

.work-card--masonry .work-card__body {
    display: none;
}

.work-card--masonry .work-card__overlay {
    position: absolute;
    display: flex;
    right: 0;
    bottom: 0;
    left: 0;
    flex-direction: column;
    gap: 2px;
    padding: var(--px-space-24) var(--px-space-8) var(--px-space-8);
    background: linear-gradient(to top, var(--px-color-media-scrim-bottom), transparent);
    color: var(--px-color-media-ink-1);
    opacity: 0;
    pointer-events: none;
    transition: opacity var(--px-motion-fast) var(--px-ease-standard);
}

.work-card--masonry:hover .work-card__overlay,
.work-card--masonry:focus-within .work-card__overlay {
    opacity: 1;
}

.work-card--masonry .work-card__overlay-title {
    overflow: hidden;
    display: -webkit-box;
    font-size: var(--px-font-size-12);
    font-weight: var(--px-font-weight-medium);
    line-height: var(--px-line-height-tight);
    text-overflow: ellipsis;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
}

.work-card--masonry .work-card__overlay-author {
    overflow: hidden;
    color: var(--px-color-media-ink-2);
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-tight);
    text-overflow: ellipsis;
    white-space: nowrap;
}

/* 瀑布流里徽标贴底会压住标题浮层，改到右上角并只在悬停时出现。 */
.work-card--masonry .work-card__badges {
    top: var(--px-space-8);
    right: var(--px-space-8);
    bottom: auto;
    justify-content: flex-end;
}

.work-card--masonry .work-card__check {
    top: var(--px-space-8);
    left: var(--px-space-8);
    border: 1px solid var(--px-color-media-border-bright);
    border-radius: var(--px-radius-full);
    background: var(--px-color-media-veil-flat);
    opacity: 0;
    visibility: hidden;
    transition:
        opacity var(--px-motion-fast) var(--px-ease-standard),
        visibility var(--px-motion-fast) var(--px-ease-standard);
}

.work-card--masonry:hover .work-card__check,
.work-card--masonry:focus-within .work-card__check,
.work-card--masonry.work-card--selected .work-card__check {
    opacity: 1;
    visibility: visible;
}

/* 悬停只加一圈细描边，与图库瓦片同一读法。 */
.work-card--masonry:hover {
    outline: 1px solid var(--px-color-border-strong);
    outline-offset: -1px;
}

.work-card--masonry .work-card__hit {
    border-radius: var(--work-card-radius, var(--px-radius-12));
}

.work-card--masonry:hover .work-card__cover {
    border-color: transparent;
}

/* 列表布局：横向一行，缩略图固定小方块，信息占满剩余宽度。 */
.work-card--list {
    flex-direction: row;
    align-items: center;
    gap: var(--px-space-12);
    padding: var(--px-space-8);
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-12);
    background: var(--px-color-bg-1);
}

.work-card--list:hover {
    border-color: var(--px-color-border);
}

.work-card--list .work-card__cover {
    width: 56px;
    flex: 0 0 56px;
    aspect-ratio: 1;
    border-radius: var(--px-radius-8);
}

/* 列表行里徽标会挤压 56px 的缩略图，这里只保留页数徽标。 */
.work-card--list .work-card__badge--ugoira,
.work-card--list .work-card__badge--missing,
.work-card--list .work-card__badge--bookmark,
.work-card--list .work-card__badge--online,
.work-card--list .work-card__badge--deleted {
    display: none;
}

.work-card--list .work-card__badges {
    right: var(--px-space-4);
    bottom: var(--px-space-4);
}

.work-card--list .work-card__body {
    flex: 1 1 auto;
}

.work-card--list .work-card__title {
    -webkit-line-clamp: 1;
}

/* 列表行里复选框靠左并排在内容之前；必须保持定位上下文，否则会被点击层盖住。 */
.work-card--list .work-card__check {
    position: relative;
    z-index: 2;
    flex: 0 0 auto;
    order: -1;
    top: 0;
    left: 0;
    background: transparent;
}

@media (prefers-reduced-motion: reduce) {
    .work-card__cover {
        transition: none;
    }

    .work-card--masonry .work-card__overlay {
        transition: none;
    }
}
</style>
