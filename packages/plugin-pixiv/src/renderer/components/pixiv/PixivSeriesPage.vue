<script setup lang="ts">
import { computed } from 'vue'
import type { PixivWorkSummary } from '@picturex/contracts'
import { PxTag } from '@xeonsky/app-ui'
import PixivCollectionPage from './PixivCollectionPage.vue'
import { cardFromWork, type PixivCardItem } from './pixiv-card'
import { orderSeriesWorks } from './pixiv-series-order'
import type { PixivWorkOpenRequest } from '../../lib/pixiv-viewer'
import { t } from '@picturex/renderer/lib/i18n'

/**
 * 系列页：连载作品的目录。
 *
 * 与作者页、标签页复用同一层外壳（返回 + 标题 + 资料区 + 跟随来源的作品区），
 * 只把资料字段换成「篇数 / 作者」，作品区换成按系列序号排好的篇章。
 * 系列是本地索引的聚合结果：来源为本地时列篇章，在线时不提供系列列表，直接说明原因。
 */
const props = withDefaults(
    defineProps<{
        /** 系列 ID */
        seriesId: string
        /** 系列标题 */
        seriesTitle: string
        /** 系列作者 ID：用于查看器队列与后续跳转 */
        authorId?: string
        /** 系列作者昵称 */
        authorName?: string
        /** 数据来源：跟随页面顶栏的「本地 / 在线」开关 */
        source: 'local' | 'online'
        /** 本地列表刷新信号 */
        revision: number
        /** 同步进行中：不因为同步进度重载列表 */
        syncing: boolean
        /** 系列内的本地作品：按 series.order 排序交给页面 */
        works?: PixivWorkSummary[]
    }>(),
    {
        authorId: '',
        authorName: '',
        works: () => [],
    },
)

/** 组件事件。 */
const emit = defineEmits<{
    /** 返回上一级 */
    back: []
    /** 打开作品查看器 */
    select: [request: PixivWorkOpenRequest]
    /** 批量下载 */
    download: [illustIds: string[]]
    /** 一次性提示 */
    notice: [message: string]
    /** 在线作品列表失败：透传给页面累计连续失败 */
    error: [message: string]
    /** 在线作品列表从失败中恢复：透传给页面清零计数 */
    recovered: []
}>()

/** 系列篇章：按系列序号排序后再建卡片模型。 */
const ordered = computed<PixivWorkSummary[]>(() => orderSeriesWorks(props.works))

/** 卡片模型。 */
const items = computed<PixivCardItem[]>(() => ordered.value.map(cardFromWork))

/** 系列篇数。 */
const total = computed<number>(() => ordered.value.length)
</script>

<template>
    <PixivCollectionPage
        :id="props.seriesId"
        class="series"
        :title="props.seriesTitle"
        kind="series"
        :author-id="props.authorId"
        :items="items"
        :source="props.source"
        :revision="props.revision"
        :syncing="props.syncing"
        has-detail
        @back="emit('back')"
        @select="emit('select', $event)"
        @download="emit('download', $event)"
        @notice="emit('notice', $event)"
        @error="emit('error', $event)"
        @recovered="emit('recovered')"
    >
        <template #meta>
            <span class="series__id px-numeric">#{{ props.seriesId }}</span>
        </template>
        <template #profile>
            <!-- 资料区只回答两件事：这个系列有多少篇、是谁画的。 -->
            <div class="series__profile">
                <p class="series__title">{{ props.seriesTitle }}</p>
                <div class="series__stats">
                    <PxTag>{{ t('pixiv.series.count', { count: total }) }}</PxTag>
                    <PxTag v-if="props.authorName">
                        {{ t('pixiv.series.author', { name: props.authorName }) }}
                    </PxTag>
                </div>
            </div>
        </template>
    </PixivCollectionPage>
</template>

<style scoped>
.series {
    display: flex;
    flex: 1;
    min-width: 0;
    min-height: 0;
    flex-direction: column;
    gap: var(--px-space-12);
    overflow: hidden;
}

.series__id {
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
}

.series__profile {
    display: flex;
    min-width: 0;
    flex-direction: column;
    gap: var(--px-space-8);
}

.series__title {
    overflow: hidden;
    margin: 0;
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-14);
    font-weight: var(--px-font-weight-medium);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.series__stats {
    display: flex;
    flex-wrap: wrap;
    gap: var(--px-space-8);
}
</style>
