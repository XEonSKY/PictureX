<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import PxEmpty from '../../design-system/components/PxEmpty.vue'
import PxIcon from '../../design-system/components/PxIcon.vue'
import PxStatePanel from '../../design-system/components/PxStatePanel.vue'
import PxSwitch from '../../design-system/components/PxSwitch.vue'
import PixivLocalWorkList from './PixivLocalWorkList.vue'
import PixivOnlineGrid from './PixivOnlineGrid.vue'
import PixivGridView from './PixivGridView.vue'
import type { PixivCardItem } from './pixiv-card'
import type { PixivViewerQueueItem, PixivWorkOpenRequest } from '../lib/pixiv-viewer'
import { useAssetLayout } from '../../util/asset-layout'
import { usePixivOfflineMode } from '../lib/pixiv-offline'
import { isHeaderCompactScroll } from '../lib/pixiv-scroll'
import { t } from '../../util/i18n'

/**
 * Pixiv 合集页（作者 / 标签 / 系列）。
 *
 * 三者结构同构：返回 + 在线开关 + 动作 → 资料区 → 错误态 → 作品区。
 * 资料内容通过 `#profile` 插槽传入，页面只负责取数与自己的资料字段，
 * 头部与作品区切换只写一份；系列的作品由调用方传入，不走作者/标签查询。
 */
const props = withDefaults(
    defineProps<{
        /** 页面标题：作者昵称或标签原文 */
        title: string
        /** 合集键：作者键或标签原文 */
        id: string
        /** 合集类型：系列页也复用这层外壳 */
        kind: 'author' | 'tag' | 'series'
        /** 数据来源：跟随页面顶栏的「本地 / 在线」开关 */
        source: 'local' | 'online'
        /** 系列页的篇章：由调用方（系列索引）提供，已按系列序号排序 */
        items?: PixivCardItem[]
        /** 系列篇章的作者 ID，用于查看器队列 */
        authorId?: string
        /** 本地列表刷新信号 */
        revision: number
        /** 是否已有资料：没有资料才把错误态显示在头部 */
        hasDetail?: boolean
        /** 资料错误文案 */
        error?: string | null
        /** 是否有可用的在线作品（作者可能只有本地数据） */
        onlineAvailable?: boolean
        /** 头部背景样式（作者用作品封面做模糊背景） */
        headStyle?: Record<string, string>
    }>(),
    {
        hasDetail: false,
        error: null,
        onlineAvailable: true,
        headStyle: () => ({}),
        items: () => [],
        authorId: '',
    },
)

/** 组件事件。 */
const emit = defineEmits<{
    /** 返回作品库 */
    back: []
    /** 打开作品查看器 */
    select: [request: PixivWorkOpenRequest]
    /** 批量下载 */
    download: [illustIds: string[]]
    /** 一次性提示 */
    notice: [message: string]
    /** 重试读取资料 */
    retry: []
    /** 在线作品列表失败：透传给页面累计连续失败 */
    error: [message: string]
    /** 在线作品列表从失败中恢复：透传给页面清零计数 */
    recovered: []
}>()

/** 系列页的布局偏好：与作品库、图库共用同一份。 */
const seriesLayout = useAssetLayout()

/** 作者/标签列表的合集类型：系列走自己的作品区，不传给这两个列表组件。 */
const listKind = computed<'author' | 'tag'>(() => (props.kind === 'tag' ? 'tag' : 'author'))

/** 离线态：未登录时不能发在线请求，开关强制关闭并只读本地作品。 */
const offline = usePixivOfflineMode()

/** 在线开关的用户意图：默认开启；关闭后只显示本地库中已有的作品。 */
const onlineWanted = ref(true)

/** 当前是否允许走在线作品：纯本地作者没有上游 ID，离线时也不能请求上游。 */
const canShowOnline = computed<boolean>(() => props.onlineAvailable && !offline.value)

/** 在线开关的可视状态：不可用时显示为关闭。 */
const onlineSwitchOn = computed<boolean>(() => canShowOnline.value && onlineWanted.value)

/** 作者/标签页的作品区是否读取上游；系列页仍按全局来源走本地索引。 */
const showOnlineWorks = computed<boolean>(() => props.kind !== 'series' && onlineSwitchOn.value)

/**
 * 切换在线开关。
 *
 * @param value 新的开关状态
 * @returns 无
 */
function onOnlineSwitch(value: boolean): void {
    onlineWanted.value = value
}

/** 作品区是否已向下滚动：折叠封面与资料卡，只保留顶部操作栏。 */
const compact = ref(false)

/**
 * 跟随作品区纵向滚动切换紧凑头部；横向滚动条不触发折叠。
 *
 * @param event 捕获到的滚动事件
 * @returns 无
 */
function onCollectionScroll(event: Event): void {
    const next = isHeaderCompactScroll(event)
    if (compact.value !== next) {
        compact.value = next
    }
}

watch(
    () => [props.kind, props.id, showOnlineWorks.value] as const,
    () => {
        compact.value = false
    },
)

/**
 * 系列卡片转成查看器请求：队列就是系列的完整篇章，没有续页。
 *
 * @param item 被点击的卡片
 * @returns 无
 */
function onSeriesCardSelect(item: PixivCardItem): void {
    const index = props.items.findIndex((entry) => entry.illustId === item.illustId)
    if (index < 0) {
        return
    }
    const queue: PixivViewerQueueItem[] = props.items.map((entry) => ({
        illustId: entry.illustId,
        title: entry.title,
        userName: entry.userName,
        userId: props.authorId,
        thumbUrl: entry.remoteUrl,
        pageCount: entry.pageCount,
        isUgoira: entry.isUgoira,
        tags: entry.tags,
    }))
    emit('select', {
        illustId: item.illustId,
        queue,
        index,
        hasMore: false,
        loadMore: null,
    })
}
</script>

<template>
    <section
        class="collection"
        :class="{ 'collection--compact': compact }"
        :aria-label="props.title"
        @scroll.capture.passive="onCollectionScroll"
    >
        <div class="collection__head">
            <div class="collection__banner" :style="props.headStyle">
                <div class="collection__banner-fade" aria-hidden="true" />
                <div class="collection__bar">
                    <button
                        type="button"
                        class="collection__tool"
                        :aria-label="t('pixiv.author.back')"
                        :title="t('pixiv.author.back')"
                        @click="emit('back')"
                    >
                        <PxIcon name="back" :size="16" />
                    </button>
                    <span class="collection__spacer"></span>
                    <!-- 作者/标签页在线开关：关闭后只列本地库中已有的作品。 -->
                    <label
                        v-if="props.kind !== 'series' && props.onlineAvailable"
                        class="collection__online"
                        :title="t('pixiv.source.onlineHint')"
                    >
                        <span class="collection__online-label">
                            {{ t('pixiv.source.online') }}
                        </span>
                        <PxSwitch
                            :model-value="onlineSwitchOn"
                            :disabled="!canShowOnline"
                            size="small"
                            @update:model-value="onOnlineSwitch"
                        />
                    </label>
                    <slot name="actions" />
                </div>
            </div>

            <div class="collection__card">
                <slot name="profile" />
                <div v-if="$slots.meta" class="collection__meta">
                    <slot name="meta" />
                </div>

                <PxStatePanel
                    v-if="props.error && !props.hasDetail"
                    class="collection__error"
                    :retry-text="t('common.retry')"
                    :title="t('common.error')"
                    :message="props.error"
                    tone="error"
                    @retry="emit('retry')"
                />
            </div>
        </div>

        <!-- 系列：本地索引里的篇章；在线不提供系列列表，直接说明。 -->
        <template v-if="props.kind === 'series'">
            <section
                v-if="props.source === 'local'"
                class="collection__works"
                :aria-label="t('pixiv.series.works')"
            >
                <PxEmpty
                    v-if="props.items.length === 0"
                    icon="picture"
                    :description="t('pixiv.series.empty')"
                />
                <PixivGridView
                    v-else
                    :items="props.items"
                    :layout="seriesLayout"
                    :loading="false"
                    :error="null"
                    :loading-more="false"
                    :has-more="false"
                    :busy="false"
                    :total="props.items.length"
                    :start-index="0"
                    :can-download="false"
                    :can-bookmark="false"
                    :progress-label="t('pixiv.loading')"
                    :empty-description="t('pixiv.series.empty')"
                    :loading-text="t('common.loading')"
                    :error-title="t('common.error')"
                    :retry-text="t('common.retry')"
                    :end-text="t('pixiv.list.end')"
                    @open="onSeriesCardSelect"
                />
            </section>
            <div v-else class="collection__offline">
                <PxEmpty icon="picture" :description="t('pixiv.series.onlineHint')" />
            </div>
        </template>
        <!-- 在线开关打开读上游作品，关闭时只列本地库中已有的作品。 -->
        <PixivLocalWorkList
            v-else-if="!showOnlineWorks"
            :id="props.id"
            :kind="listKind"
            :revision="props.revision"
            @select="emit('select', $event)"
        />
        <PixivOnlineGrid
            v-else
            :id="props.id"
            :kind="listKind"
            active
            @select="emit('select', $event)"
            @download="emit('download', $event)"
            @notice="emit('notice', $event)"
            @error="emit('error', $event)"
            @recovered="emit('recovered')"
        />
    </section>
</template>

<style scoped>
.collection {
    display: flex;
    flex: 1;
    min-width: 0;
    min-height: 0;
    flex-direction: column;
    gap: var(--px-space-12);
    overflow: hidden;
}

.collection__head {
    position: relative;
    display: flex;
    flex: 0 0 auto;
    flex-direction: column;
    margin-inline: var(--px-page-gutter);
}

/* 顶部横幅：有资料封面时清晰展示，没有封面时用主题渐变兜底。 */
.collection__banner {
    position: relative;
    height: 168px;
    overflow: hidden;
    border-radius: var(--px-radius-20);
    background-color: var(--px-color-bg-3);
    background-image: var(
        --collection-cover,
        linear-gradient(
            120deg,
            color-mix(in srgb, var(--px-color-brand) 18%, var(--px-color-bg-3)) 0%,
            var(--px-color-bg-3) 50%,
            color-mix(in srgb, var(--px-color-pixiv-brand) 18%, var(--px-color-bg-3)) 100%
        )
    );
    background-position: center;
    background-size: cover;
    transition: height var(--px-motion-base) var(--px-ease-standard);
}

/* 滚动后收成一条工具栏高度的横幅，把空间还给作品列表。 */
.collection--compact .collection__banner {
    height: 56px;
}

.collection__banner-fade {
    position: absolute;
    background: linear-gradient(
        180deg,
        transparent 35%,
        color-mix(in srgb, var(--px-color-media-stage) 28%, transparent)
    );
    pointer-events: none;
    inset: 0;
}

/* 标题栏按钮悬浮在封面内部，与封面边缘保持 16px 内边距。 */
.collection__bar {
    position: absolute;
    z-index: 2;
    display: flex;
    align-items: center;
    gap: var(--px-space-8);
    inset-block-start: 16px;
    inset-inline: 16px;
    transition: inset-block-start var(--px-motion-base) var(--px-ease-standard);
}

.collection--compact .collection__bar {
    inset-block-start: 12px;
}

.collection__tool {
    display: inline-flex;
    width: 32px;
    height: 32px;
    align-items: center;
    justify-content: center;
    padding: 0;
    border: 1px solid color-mix(in srgb, var(--px-color-media-ink-1) 22%, transparent);
    border-radius: 20px;
    background: color-mix(in srgb, var(--px-color-media-stage) 35%, transparent);
    color: var(--px-color-media-ink-1);
    cursor: pointer;
    backdrop-filter: blur(var(--px-media-blur-base)) saturate(180%);
    box-shadow:
        inset 0 1px 0 color-mix(in srgb, var(--px-color-media-ink-1) 35%, transparent),
        var(--px-color-media-shadow-1);
    transition: background var(--px-motion-fast) var(--px-ease-standard);
}

.collection__tool:hover {
    background: color-mix(in srgb, var(--px-color-media-stage) 55%, transparent);
}

.collection__spacer {
    flex: 1;
}

/* 在线开关：与返回按钮同一套封面玻璃底，文字与开关横向排布。 */
.collection__online {
    display: inline-flex;
    height: 32px;
    align-items: center;
    gap: var(--px-space-8);
    padding: 0 var(--px-space-8) 0 var(--px-space-12);
    border: 1px solid color-mix(in srgb, var(--px-color-media-ink-1) 22%, transparent);
    border-radius: 20px;
    background: color-mix(in srgb, var(--px-color-media-stage) 35%, transparent);
    color: var(--px-color-media-ink-1);
    cursor: pointer;
    font-size: var(--px-font-size-12);
    line-height: 18px;
    backdrop-filter: blur(var(--px-media-blur-base)) saturate(180%);
    box-shadow:
        inset 0 1px 0 color-mix(in srgb, var(--px-color-media-ink-1) 35%, transparent),
        var(--px-color-media-shadow-1);
}

.collection__online-label {
    line-height: 1;
    user-select: none;
    white-space: nowrap;
}

/* 资料卡上移压住封面下沿，左右与横幅对齐；卡片内容由各页面的 profile 插槽提供。 */
.collection__card {
    position: relative;
    z-index: 1;
    display: flex;
    flex-direction: column;
    gap: var(--px-space-8);
    max-height: 1200px;
    margin-block-start: -58px;
    overflow: hidden;
    padding: 14px 16px 12px;
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-20);
    background: var(--px-color-bg-1);
    transition:
        max-height var(--px-motion-base) var(--px-ease-standard),
        margin-block-start var(--px-motion-base) var(--px-ease-standard),
        padding-block var(--px-motion-base) var(--px-ease-standard),
        border-color var(--px-motion-base) var(--px-ease-standard),
        opacity var(--px-motion-fast) var(--px-ease-standard);
}

.collection--compact .collection__card {
    max-height: 0;
    margin-block-start: 0;
    padding-block: 0;
    border-color: transparent;
    opacity: 0;
    pointer-events: none;
}

.collection__meta {
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

.collection__error {
    position: relative;
    z-index: 1;
}

.collection__offline {
    display: flex;
    flex: 1;
    align-items: center;
    justify-content: center;
}

/* 系列篇章复用共享列表自己的滚动容器，这里只提供弹性高度，避免出现第二根滚动条。 */
.collection__works {
    display: flex;
    flex: 1;
    min-height: 0;
    flex-direction: column;
    scroll-margin-block-start: var(--px-space-12);
}
</style>
