<script setup lang="ts">
import { computed } from 'vue'
import PxEmpty from '../../design-system/components/PxEmpty.vue'
import PxIcon from '../../design-system/components/PxIcon.vue'
import PxIconButton from '../../design-system/components/PxIconButton.vue'
import PxStatePanel from '../../design-system/components/PxStatePanel.vue'
import PixivLocalWorkList from './PixivLocalWorkList.vue'
import PixivOnlineGrid from './PixivOnlineGrid.vue'
import PixivGridView from './PixivGridView.vue'
import type { PixivCardItem } from './pixiv-card'
import type { PixivViewerQueueItem, PixivWorkOpenRequest } from '../lib/pixiv-viewer'
import { useAssetLayout } from '../../util/asset-layout'
import { t } from '../../util/i18n'

/**
 * Pixiv 合集页（作者 / 标签 / 系列）。
 *
 * 三者结构同构：返回 + 标题 + 动作 → 资料区 → 错误态 → 跟随全局来源的作品区。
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
    <section class="collection" :aria-label="props.title">
        <header class="collection__head" :style="props.headStyle">
            <div class="collection__bar">
                <PxIconButton :label="t('pixiv.author.back')" @click="emit('back')">
                    <PxIcon name="back" :size="16" />
                </PxIconButton>
                <h2 class="collection__name">{{ props.title }}</h2>
                <slot name="meta" />
                <span class="collection__spacer"></span>
                <slot name="actions" />
            </div>

            <slot name="profile" />

            <PxStatePanel
                v-if="props.error && !props.hasDetail"
                class="collection__error"
                :retry-text="t('common.retry')"
                :title="t('common.error')"
                :message="props.error"
                tone="error"
                @retry="emit('retry')"
            />
        </header>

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
        <!-- 其它合集跟随全局来源：本地只读本地库，在线直接读上游；切换即重建。 -->
        <PixivLocalWorkList
            v-else-if="props.source === 'local'"
            :id="props.id"
            :kind="listKind"
            :revision="props.revision"
            @select="emit('select', $event)"
        />
        <PixivOnlineGrid
            v-else-if="props.onlineAvailable"
            :id="props.id"
            :kind="listKind"
            active
            @select="emit('select', $event)"
            @download="emit('download', $event)"
            @notice="emit('notice', $event)"
            @error="emit('error', $event)"
            @recovered="emit('recovered')"
        />
        <!-- 在线象限但没有上游 ID：说明原因，不去请求上游。 -->
        <div v-else class="collection__offline">
            <slot name="offline">
                <PxEmpty icon="picture" :description="t('pixiv.author.onlineUnavailable')" />
            </slot>
        </div>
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
    overflow: hidden;
    flex-direction: column;
    gap: var(--px-space-12);
    margin-inline: var(--px-page-gutter);
    padding: var(--px-space-12) var(--px-space-16);
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-20);
    background-color: var(--px-color-bg-1);
    background-image: var(--collection-cover, none);
    background-position: center;
    background-size: cover;
}

/* 封面之上压一层主题色渐变，保证文字对比度。 */
.collection__head::before {
    position: absolute;
    z-index: 0;
    background: linear-gradient(
        90deg,
        color-mix(in srgb, var(--px-color-bg-1) 92%, transparent),
        color-mix(in srgb, var(--px-color-bg-1) 72%, transparent)
    );
    content: '';
    inset: 0;
}

.collection__bar,
.collection__head > :slotted(*) {
    position: relative;
    z-index: 1;
}

/* 资料错误态由本组件渲染而不是插槽内容，单独抬一层压住封面渐变。 */
.collection__error {
    position: relative;
    z-index: 1;
}

.collection__bar {
    display: flex;
    align-items: center;
    gap: var(--px-space-8);
}

.collection__name {
    overflow: hidden;
    margin: 0;
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-18);
    font-weight: var(--px-font-weight-bold);
    letter-spacing: var(--px-tracking-tight);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.collection__spacer {
    flex: 1;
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
