<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { PixivComment, PixivOnlineWork } from '../../contracts'
import Descriptions, { DescriptionsItem } from 'antdv-next/dist/descriptions/index'
import PxButton from '../../design-system/components/PxButton.vue'
import PxIcon from '../../design-system/components/PxIcon.vue'
import PxTag from '../../design-system/components/PxTag.vue'
import { t } from '../../util/i18n'
import ViewerDetailPanel from '../../components/viewer/ViewerDetailPanel.vue'
import ViewerDetailSection from '../../components/viewer/ViewerDetailSection.vue'
import PixivAuthorCard from './PixivAuthorCard.vue'
import PixivRemoteThumb from './PixivRemoteThumb.vue'
import { resizePixivThumbUrl } from './pixiv-card'
import PixivWorkComments from './PixivWorkComments.vue'

/**
 * 作品查看器的右侧详情抽屉。
 *
 * 只负责渲染：详情字段、评论状态与本地库命中都由父组件传入，
 * 交互通过事件回传，抽屉内不持有业务状态。
 * 面板分为「作品信息」与「评论」两页，评论入口位于标签下方，不再与信息流混排。
 */
const props = withDefaults(
    defineProps<{
        /** 作品标题 */
        title: string
        /** 作者昵称 */
        userName: string
        /** 当前作品号 */
        illustId: string
        /** 当前页序号（1 起） */
        pageIndex: number
        /** 作品总页数 */
        pageCount: number
        /** 是否已收藏 */
        bookmarked: boolean
        /** 收藏写入中 */
        bookmarkBusy: boolean
        /** 收藏状态是否已知 */
        bookmarkReady: boolean
        /** 作者键；空字符串表示无法跳转 */
        authorKey: string
        /** 作品类型标签 */
        detailType: string | null
        /** 首图尺寸 */
        detailSize: string | null
        /** 发布时间 */
        detailPublished: string | null
        /** 系列名与序号 */
        detailSeries: string | null
        /** 浏览、收藏与评论统计 */
        detailStats: string | null
        /** 作品简介 */
        detailDescription: string
        /** 本地库命中信息 */
        localSource: { localPages: number; assetCount: number } | null
        /** 本地资产定位 */
        localTarget: { albumId: number; seq: number } | null
        /** 当前是否只拿到缩略图 */
        thumbOnly: boolean
        /** 相关作品 */
        related: PixivOnlineWork[]
        /** 相关作品加载中 */
        relatedLoading: boolean
        /** 是否本地模式 */
        offline: boolean
        /** 标签列表 */
        tags: string[]
        /** 当前作品的评论 */
        comments: PixivComment[]
        /** 评论总数（来自上游统计）；未知时为 null */
        commentTotal?: number | null
        /** 评论下一页游标 */
        commentCursor: string | null
        /** 评论首屏加载中 */
        commentLoading: boolean
        /** 评论翻页加载中 */
        commentMore: boolean
        /** 评论加载失败原因 */
        commentError: string | null
        /** 评论发送中 */
        commentPosting: boolean
    }>(),
    { commentTotal: null },
)

const emit = defineEmits<{
    /** 关闭抽屉 */
    close: []
    /** 切换收藏 */
    'toggle-bookmark': []
    /** 打开作者页 */
    'open-author': []
    /** 打开系列页 */
    'open-series': []
    /** 在本地库打开当前作品 */
    'open-local': []
    /** 跳到指定页 */
    'select-page': [page: number]
    /** 打开相关作品 */
    'open-related': [work: PixivOnlineWork]
    /** 点击标签 */
    tag: [tag: string]
    /** 加载评论下一页 */
    'comments-more': []
    /** 发送评论 */
    'comments-post': []
    /** 进入评论面板：宿主可据此按需加载评论 */
    'comments-open': []
    /** 滚动到推荐作品区块附近，交给父组件按需请求 */
    'related-visible': []
}>()

/** 评论输入框内容；由父组件持有，抽屉重开时保留未发送草稿。 */
const commentDraft = defineModel<string>('commentDraft', { default: '' })

/** 当前信息面板的页面：作品信息或评论。 */
const view = ref<'info' | 'comments'>('info')

/** 推荐作品锚点：进入视口才请求，打开抽屉不立即打上游。 */
const relatedAnchor = ref<HTMLElement | null>(null)

/** 推荐作品可见性观察器。 */
let relatedObserver: IntersectionObserver | null = null

/** 评论入口右侧的数量：上游统计优先，其次用已加载条数兜底。 */
const commentCount = computed<number | null>(() => {
    if (props.offline) {
        return null
    }
    if (props.commentTotal !== null && props.commentTotal !== undefined) {
        return props.commentTotal
    }
    return props.comments.length > 0 ? props.comments.length : null
})

/** 打开独立评论面板。 */
function openComments(): void {
    view.value = 'comments'
    emit('comments-open')
}

/** 回到作品信息面板。 */
function backToWork(): void {
    view.value = 'info'
}

/**
 * 重新挂载推荐作品的可见性观察器。
 *
 * 切回信息面板或切换作品后锚点会重建，必须在 DOM 更新后再观察，
 * 否则推荐作品区块不会再触发按需加载。
 *
 * @returns 无
 */
function observeRelated(): void {
    relatedObserver?.disconnect()
    relatedObserver = null
    if (view.value !== 'info') {
        return
    }
    const element = relatedAnchor.value
    if (!element || typeof IntersectionObserver !== 'function') {
        emit('related-visible')
        return
    }
    relatedObserver = new IntersectionObserver(
        (entries) => {
            if (!entries.some((entry) => entry.isIntersecting)) {
                return
            }
            relatedObserver?.disconnect()
            relatedObserver = null
            emit('related-visible')
        },
        { rootMargin: '120px 0px' },
    )
    relatedObserver.observe(element)
}

onMounted(() => {
    observeRelated()
})

watch(view, (next) => {
    if (next === 'info') {
        void nextTick(observeRelated)
        return
    }
    relatedObserver?.disconnect()
    relatedObserver = null
})

watch(
    () => props.illustId,
    () => {
        view.value = 'info'
        void nextTick(observeRelated)
    },
)

onBeforeUnmount(() => {
    relatedObserver?.disconnect()
    relatedObserver = null
})
</script>

<template>
    <ViewerDetailPanel
        class="pixiv-viewer__drawer"
        media
        :title="t('pixiv.panel.title')"
        :close-label="t('common.close')"
        @close="emit('close')"
    >
        <!-- 独立评论面板：评论只在这里渲染，不再夹在作品信息与标签之间。 -->
        <template v-if="view === 'comments'">
            <button type="button" class="pixiv-drawer__back" @click="backToWork">
                <PxIcon name="back" :size="14" />
                <span>{{ t('pixiv.panel.backToWork') }}</span>
            </button>
            <PixivWorkComments
                v-model:draft="commentDraft"
                :comments="props.comments"
                :cursor="props.commentCursor"
                :loading="props.commentLoading"
                :more="props.commentMore"
                :error="props.commentError"
                :posting="props.commentPosting"
                @load-more="emit('comments-more')"
                @post="emit('comments-post')"
            />
        </template>

        <template v-else>
            <!-- 作品头部：直接排布在抽屉底板上，不再套第二层卡片。 -->
            <header class="pixiv-drawer__hero">
                <h3 class="pixiv-drawer__work">{{ props.title || '—' }}</h3>
                <p class="pixiv-drawer__byline">
                    <span class="pixiv-drawer__byline-name">{{ props.userName || '—' }}</span>
                    <span class="pixiv-drawer__dot" aria-hidden="true">·</span>
                    <span class="pixiv-drawer__byline-id px-selectable">{{ props.illustId }}</span>
                    <span class="pixiv-drawer__byline-page">
                        {{
                            t('pixiv.panel.pageOf', {
                                current: props.pageIndex,
                                total: props.pageCount,
                            })
                        }}
                    </span>
                </p>
                <div class="pixiv-drawer__actions">
                    <!-- 收藏为次要按钮：未登录时置灰而非隐藏，已收藏走强调色描边。 -->
                    <PxButton
                        class="pixiv-btn pixiv-btn--follow"
                        size="small"
                        :class="{ 'pixiv-btn--on': props.bookmarked }"
                        :loading="props.bookmarkBusy"
                        :disabled="!props.bookmarkReady || props.bookmarkBusy"
                        :aria-pressed="props.bookmarked"
                        @click="emit('toggle-bookmark')"
                    >
                        <PxIcon :name="props.bookmarked ? 'star-filled' : 'star'" :size="14" />
                        <span class="pixiv-btn__text">
                            {{
                                props.bookmarked
                                    ? t('pixiv.viewer.unbookmark')
                                    : t('pixiv.viewer.bookmark')
                            }}
                        </span>
                    </PxButton>
                    <!-- 查看作者页 = 中性描边次要按钮，不用纯文字。 -->
                    <PxButton
                        class="pixiv-btn pixiv-btn--author"
                        size="small"
                        :disabled="props.authorKey === ''"
                        @click="emit('open-author')"
                    >
                        <span class="pixiv-btn__text">
                            {{ t('pixiv.author.openPage') }}
                        </span>
                    </PxButton>
                </div>
            </header>

            <ViewerDetailSection
                v-if="
                    props.detailType ||
                    props.detailSize ||
                    props.detailPublished ||
                    props.detailSeries ||
                    props.detailStats ||
                    props.detailDescription
                "
                media
                :title="t('pixiv.detail.section')"
            >
                <Descriptions
                    v-if="
                        props.detailType ||
                        props.detailSize ||
                        props.detailPublished ||
                        props.detailSeries
                    "
                    class="pixiv-drawer__desc"
                    :column="1"
                    size="small"
                    :colon="false"
                >
                    <DescriptionsItem v-if="props.detailType" :label="t('pixiv.detail.type')">
                        {{ props.detailType }}
                    </DescriptionsItem>
                    <DescriptionsItem v-if="props.detailSize" :label="t('pixiv.detail.size')">
                        <span class="px-num">{{ props.detailSize }}</span>
                    </DescriptionsItem>
                    <DescriptionsItem
                        v-if="props.detailPublished"
                        :label="t('pixiv.detail.published')"
                    >
                        {{ props.detailPublished }}
                    </DescriptionsItem>
                    <DescriptionsItem v-if="props.detailSeries" :label="t('pixiv.detail.series')">
                        <button
                            type="button"
                            class="pixiv-drawer__link"
                            @click="emit('open-series')"
                        >
                            {{ props.detailSeries }}
                        </button>
                    </DescriptionsItem>
                </Descriptions>
                <p v-if="props.detailStats" class="pixiv-drawer__stats px-num">
                    {{ props.detailStats }}
                </p>
                <p v-if="props.detailDescription" class="pixiv-drawer__description">
                    {{ props.detailDescription }}
                </p>
            </ViewerDetailSection>

            <PixivAuthorCard
                v-if="props.authorKey !== ''"
                :author-key="props.authorKey"
                :illust-id="props.illustId"
                :name="props.userName"
                @navigate="emit('open-author')"
            />

            <!-- 本地库命中：只读本地数据，未下载的作品不出现这块。 -->
            <ViewerDetailSection
                v-if="props.localSource"
                media
                :title="t('pixiv.viewer.localSource')"
            >
                <p class="pixiv-drawer__line">
                    {{
                        t('pixiv.viewer.localPages', {
                            local: props.localSource.localPages,
                            total: props.pageCount,
                        })
                    }}
                    <template v-if="props.localSource.assetCount > 0">
                        ·
                        {{ t('pixiv.author.assets', { count: props.localSource.assetCount }) }}
                    </template>
                </p>
                <div class="pixiv-drawer__actions">
                    <PxButton
                        class="pixiv-btn"
                        size="small"
                        :disabled="!props.localTarget"
                        @click="emit('open-local')"
                    >
                        <span class="pixiv-btn__text">
                            {{ t('pixiv.viewer.openLocal') }}
                        </span>
                    </PxButton>
                </div>
            </ViewerDetailSection>

            <ViewerDetailSection
                v-if="props.pageCount > 1 || props.thumbOnly"
                media
                :title="t('pixiv.panel.pageList')"
            >
                <div v-if="props.pageCount > 1" class="pixiv-drawer__pages">
                    <PxButton
                        v-for="page in props.pageCount"
                        :key="page"
                        size="small"
                        :type="page === props.pageIndex ? 'primary' : 'text'"
                        :aria-pressed="page === props.pageIndex"
                        @click="emit('select-page', page)"
                    >
                        {{ page }}
                    </PxButton>
                </div>
                <p v-if="props.thumbOnly" class="pixiv-drawer__hint">
                    {{ t('pixiv.viewer.thumbOnly') }}
                </p>
            </ViewerDetailSection>

            <!-- 标签：直接平铺，不套卡片背景与内边距；评论入口紧随其后。 -->
            <section class="pixiv-drawer__tags-block">
                <ul v-if="props.tags.length > 0" class="pixiv-drawer__tags">
                    <li v-for="tag in props.tags" :key="tag">
                        <PxTag
                            class="pixiv-drawer__tag"
                            role="button"
                            tabindex="0"
                            @click="emit('tag', tag)"
                            @keydown.enter.prevent="emit('tag', tag)"
                            @keydown.space.prevent="emit('tag', tag)"
                        >
                            {{ tag }}
                        </PxTag>
                    </li>
                </ul>
                <p v-else class="pixiv-drawer__hint">—</p>
            </section>

            <button
                v-if="!props.offline"
                type="button"
                class="pixiv-drawer__comments-entry"
                @click="openComments"
            >
                <span class="pixiv-drawer__comments-icon" aria-hidden="true">
                    <PxIcon name="message" :size="16" />
                </span>
                <span class="pixiv-drawer__comments-label">{{ t('pixiv.comments.title') }}</span>
                <span v-if="commentCount !== null" class="pixiv-drawer__comments-count px-num">
                    {{ commentCount }}
                </span>
                <PxIcon class="pixiv-drawer__comments-arrow" name="chevron-right" :size="14" />
            </button>

            <!-- 推荐作品放在信息流末尾：先看作者/标签，滚到底部才请求上游。 -->
            <div ref="relatedAnchor" class="pixiv-drawer__anchor" aria-hidden="true"></div>
            <ViewerDetailSection
                v-if="!props.offline && (props.relatedLoading || props.related.length > 0)"
                media
                :title="t('pixiv.related.title')"
            >
                <div
                    v-if="props.relatedLoading"
                    class="pixiv-drawer__related"
                    role="status"
                    :aria-label="t('common.loading')"
                >
                    <span
                        v-for="slot in 9"
                        :key="slot"
                        class="pixiv-drawer__related-skeleton"
                        aria-hidden="true"
                    />
                </div>
                <div v-else class="pixiv-drawer__related">
                    <button
                        v-for="item in props.related"
                        :key="item.illustId"
                        type="button"
                        class="pixiv-drawer__related-item"
                        :title="item.title"
                        @click="emit('open-related', item)"
                    >
                        <span class="pixiv-drawer__related-thumb">
                            <PixivRemoteThumb
                                :remote-url="resizePixivThumbUrl(item.thumbUrl, 'medium')"
                                usage="thumb"
                                eager
                                :show-ring="false"
                            />
                        </span>
                        <span class="pixiv-drawer__related-name">{{ item.title }}</span>
                    </button>
                </div>
            </ViewerDetailSection>
        </template>
    </ViewerDetailPanel>
</template>

<style scoped>
/* 抽屉与相册查看器同几何：右缘内缩、360 上限、20 圆角。 */
.pixiv-viewer__drawer {
    position: absolute;
    z-index: 5;
    top: calc(var(--px-space-40) + var(--px-space-24));
    right: var(--px-space-16);
    bottom: var(--px-space-16);
    display: flex;
    width: min(360px, calc(100% - var(--px-space-32)));
    flex-direction: column;
    gap: var(--px-space-16);
    padding: var(--px-space-16);
    overflow-y: auto;
    border: 1px solid var(--px-color-media-line-strong);
    border-radius: var(--px-radius-20);
    background: var(--px-color-media-panel-strong);
    color: var(--px-color-text-on-accent);
    backdrop-filter: blur(var(--px-media-blur-thick)) saturate(var(--px-media-saturate));
    box-shadow: var(--px-color-media-shadow-3);
    -webkit-app-region: no-drag;
}

/* 性能模式没有背景模糊，改回高不透明度底板保证对比度。 */
html[data-visuals='performance'] .pixiv-viewer__drawer {
    background: var(--px-color-media-veil-strong);
}

/* 返回信息面板：轻量文字按钮，只用图标与文字区分层级。 */
.pixiv-drawer__back {
    display: inline-flex;
    align-self: flex-start;
    height: var(--px-control-h-sm);
    align-items: center;
    gap: var(--px-space-4);
    padding: 0 var(--px-space-8) 0 var(--px-space-4);
    border: 0;
    border-radius: var(--px-radius-8);
    background: transparent;
    color: var(--px-color-media-ink-2);
    cursor: pointer;
    font: inherit;
    font-size: var(--px-font-size-12);
    line-height: 18px;
    transition:
        background var(--px-motion-fast) var(--px-ease-standard),
        color var(--px-motion-fast) var(--px-ease-standard);
}

.pixiv-drawer__back:hover {
    background: var(--px-color-media-fill);
    color: var(--px-color-media-ink-1);
}

.pixiv-drawer__back:focus-visible {
    outline: 2px solid var(--px-color-brand);
    outline-offset: 2px;
}

/* 作品头部：平铺排版，标题、作者行与操作按钮依次排列。 */
.pixiv-drawer__hero {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-8);
    padding-block-end: var(--px-space-12);
    border-bottom: 1px solid var(--px-color-media-line);
}

.pixiv-drawer__work {
    margin: 0;
    color: var(--px-color-media-ink-1);
    font-size: var(--px-font-size-16);
    font-weight: 600;
    line-height: 1.45;
    overflow-wrap: anywhere;
}

.pixiv-drawer__byline {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--px-space-4) var(--px-space-8);
    margin: 0;
    color: var(--px-color-media-ink-2);
    font-size: var(--px-font-size-12);
    line-height: 1.5;
}

.pixiv-drawer__byline-name {
    color: var(--px-color-media-ink-1);
    font-weight: 500;
}

.pixiv-drawer__dot {
    color: var(--px-color-media-ink-3);
}

.pixiv-drawer__byline-page {
    color: var(--px-color-media-ink-2);
    font-variant-numeric: tabular-nums;
}

/* 作品信息：交给 AntdvNext Descriptions 排版，只改透明底与媒体色阶。 */
.pixiv-drawer__desc :deep(.ant-descriptions-view) {
    border: 0;
}

.pixiv-drawer__desc :deep(.ant-descriptions-item-label),
.pixiv-drawer__desc :deep(.ant-descriptions-item-content) {
    padding: 0 0 var(--px-space-8);
}

.pixiv-drawer__desc :deep(.ant-descriptions-item-label) {
    width: 64px;
    padding-inline-end: var(--px-space-12);
    color: var(--px-color-media-ink-2);
    font-size: var(--px-font-size-12);
    line-height: 1.55;
    vertical-align: baseline;
}

.pixiv-drawer__desc :deep(.ant-descriptions-item-content) {
    color: var(--px-color-media-ink-1);
    font-size: var(--px-font-size-12);
    line-height: 1.55;
    overflow-wrap: anywhere;
}

.pixiv-drawer__link {
    padding: 0;
    border: 0;
    background: transparent;
    color: var(--px-color-brand);
    cursor: pointer;
    font: inherit;
    text-align: start;
}

.pixiv-drawer__link:hover {
    text-decoration: underline;
}

.pixiv-drawer__stats {
    margin: 0;
    padding-block-start: var(--px-space-8);
    border-block-start: 1px solid var(--px-color-media-line-subtle);
    color: var(--px-color-media-ink-2);
    font-size: var(--px-font-size-12);
    line-height: 1.55;
}

.pixiv-drawer__description {
    margin: 0;
    color: var(--px-color-media-ink-2);
    font-size: var(--px-font-size-12);
    line-height: 1.65;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
}

.pixiv-drawer__line,
.pixiv-drawer__hint {
    margin: 0;
    color: var(--px-color-media-ink-2);
    font-size: var(--px-font-size-12);
    line-height: 1.6;
}

.pixiv-drawer__actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--px-space-8);
}

/*
 * 抽屉里的次要按钮：中性描边 + 深色玻璃底。
 * 收藏未选中为中性、选中为强调色描边 + 实心星标；查看作者页始终保持中性。
 * 不用 primary 实心块，也不用与正文同色的无边框纯文字。
 */
.pixiv-drawer__actions :deep(.pixiv-btn.ant-btn) {
    display: inline-flex;
    align-items: center;
    gap: var(--px-space-4);
    border: 1px solid var(--px-color-media-line-strong);
    border-radius: var(--px-radius-8);
    background: var(--px-color-media-fill);
    color: var(--px-color-media-ink-1);
    font-size: var(--px-font-size-12);
    line-height: 18px;
    box-shadow: none;
    transition:
        border-color var(--px-motion-fast) var(--px-ease-standard),
        background var(--px-motion-fast) var(--px-ease-standard);
}

.pixiv-drawer__actions :deep(.pixiv-btn.ant-btn:hover:not(:disabled)) {
    border-color: var(--px-color-media-border-bright);
    background: var(--px-color-media-fill-hover);
    color: var(--px-color-media-ink-1);
}

/* 选中态（已收藏）：强调色描边 + 与品牌色同向的填充。 */
.pixiv-drawer__actions :deep(.pixiv-btn--on.ant-btn) {
    border-color: var(--px-color-brand);
    background: color-mix(in srgb, var(--px-color-brand) 26%, var(--px-color-media-fill));
    color: var(--px-color-media-ink-1);
}

.pixiv-drawer__actions :deep(.pixiv-btn--on.ant-btn:hover:not(:disabled)) {
    border-color: var(--px-color-brand);
    background: color-mix(in srgb, var(--px-color-brand) 34%, var(--px-color-media-fill));
    color: var(--px-color-media-ink-1);
}

/* 禁用态保留描边，只降一档对比度，避免「灰到看不清」。 */
.pixiv-drawer__actions :deep(.pixiv-btn.ant-btn:disabled) {
    border-color: var(--px-color-media-line);
    background: transparent;
    color: var(--px-color-media-ink-2);
    opacity: 0.55;
}

.pixiv-drawer__actions :deep(.pixiv-btn .anticon) {
    color: currentColor;
}

.pixiv-btn__text {
    white-space: nowrap;
}

/* 性能模式没有背景模糊：半透明填充换成不透明抬高底色，保证描边与文字都看得清。 */
html[data-visuals='performance']
    .pixiv-drawer__actions
    :deep(.pixiv-btn.ant-btn:not(.pixiv-btn--on)) {
    background: var(--px-color-media-fill-strong);
}

.pixiv-drawer__pages {
    display: flex;
    flex-wrap: wrap;
    gap: var(--px-space-4);
}

.pixiv-drawer__pages :deep(.ant-btn) {
    min-width: 32px;
    padding-inline: var(--px-space-8);
    border-color: var(--px-color-media-line);
    color: var(--px-color-media-ink-1);
    font-variant-numeric: tabular-nums;
}

/* 标签区：不要背景与内边距，让标签直接落在抽屉底板上。 */
.pixiv-drawer__tags-block {
    padding: 0;
    border: 0;
    background: transparent;
}

.pixiv-drawer__tags {
    display: flex;
    margin: 0;
    padding: 0;
    flex-wrap: wrap;
    gap: var(--px-space-8);
    list-style: none;
}

/* 标签：复用 AntdvNext Tag，去掉默认底色与阴影，只保留细描边胶囊。 */
.pixiv-drawer__tag.ant-tag {
    display: inline-flex;
    height: 28px;
    align-items: center;
    margin: 0;
    padding: 0 var(--px-space-12);
    border: 1px solid var(--px-color-media-line-strong);
    border-radius: var(--px-radius-full);
    background: transparent;
    color: var(--px-color-media-ink-1);
    cursor: pointer;
    font-family: inherit;
    font-size: var(--px-font-size-12);
    line-height: 18px;
    transition:
        border-color var(--px-motion-fast) var(--px-ease-standard),
        color var(--px-motion-fast) var(--px-ease-standard);
}

.pixiv-drawer__tag.ant-tag:hover {
    border-color: var(--px-color-brand);
    color: var(--px-color-media-ink-1);
}

.pixiv-drawer__tag.ant-tag:focus-visible {
    outline: 2px solid var(--px-color-brand);
    outline-offset: 2px;
}

/* 评论入口：标签下方的一行可点击区域，用上下细线分隔而不铺卡片底色。 */
.pixiv-drawer__comments-entry {
    display: flex;
    width: 100%;
    min-height: 44px;
    align-items: center;
    gap: var(--px-space-8);
    padding: var(--px-space-8) 0;
    border: 0;
    border-block: 1px solid var(--px-color-media-line);
    background: transparent;
    color: var(--px-color-media-ink-1);
    cursor: pointer;
    font: inherit;
    text-align: start;
    transition: color var(--px-motion-fast) var(--px-ease-standard);
}

.pixiv-drawer__comments-entry:hover {
    color: var(--px-color-brand);
}

.pixiv-drawer__comments-entry:focus-visible {
    outline: 2px solid var(--px-color-brand);
    outline-offset: 2px;
}

.pixiv-drawer__comments-icon {
    display: inline-flex;
    flex: 0 0 auto;
    color: var(--px-color-media-ink-2);
}

.pixiv-drawer__comments-entry:hover .pixiv-drawer__comments-icon {
    color: currentColor;
}

.pixiv-drawer__comments-label {
    flex: 1 1 auto;
    font-size: var(--px-font-size-14);
    line-height: 20px;
    font-weight: var(--px-font-weight-medium);
}

.pixiv-drawer__comments-count {
    flex: 0 0 auto;
    color: var(--px-color-media-ink-2);
    font-size: var(--px-font-size-12);
    line-height: 18px;
    font-variant-numeric: tabular-nums;
}

.pixiv-drawer__comments-arrow {
    flex: 0 0 auto;
    color: var(--px-color-media-ink-3);
}

/* 相关作品：三列小卡，封面固定 3:4，标题两行截断。 */
.pixiv-drawer__anchor {
    height: 1px;
}

.pixiv-drawer__related {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: var(--px-space-8);
}

.pixiv-drawer__related-item {
    display: flex;
    min-width: 0;
    flex-direction: column;
    gap: var(--px-space-4);
    padding: 0;
    border: none;
    background: none;
    color: inherit;
    cursor: pointer;
    text-align: left;
}

.pixiv-drawer__related-thumb {
    position: relative;
    display: block;
    width: 100%;
    aspect-ratio: 3 / 4;
    overflow: hidden;
    border-radius: var(--px-radius-8);
    background: var(--px-color-media-fill);
}

.pixiv-drawer__related-item:hover .pixiv-drawer__related-thumb {
    outline: 1px solid var(--px-color-brand);
}

.pixiv-drawer__related-skeleton {
    display: block;
    width: 100%;
    aspect-ratio: 3 / 4;
    border-radius: var(--px-radius-8);
    background: color-mix(in srgb, currentColor 10%, transparent);
    animation: pixiv-related-pulse 1.5s var(--px-ease-standard) infinite alternate;
}

@keyframes pixiv-related-pulse {
    from {
        opacity: 0.45;
    }

    to {
        opacity: 0.9;
    }
}

.pixiv-drawer__related-name {
    display: -webkit-box;
    overflow: hidden;
    color: var(--px-color-media-ink-2);
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-tight);
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
}

@media (max-width: 599px) {
    .pixiv-viewer__drawer {
        top: var(--px-space-8);
        right: var(--px-space-8);
        bottom: var(--px-space-8);
        left: var(--px-space-8);
        width: auto;
    }
}

@media (prefers-reduced-motion: reduce) {
    .pixiv-drawer__back,
    .pixiv-drawer__tag,
    .pixiv-drawer__comments-entry {
        transition: none;
    }

    .pixiv-drawer__related-skeleton {
        animation: none;
    }
}
</style>
