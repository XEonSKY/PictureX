<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import type { PixivComment, PixivOnlineWork } from '@picturex/contracts'
import { PxButton, PxIcon } from '@xeonsky/app-ui'
import { t } from '@picturex/renderer/lib/i18n'
import ViewerDetailPanel from '@picturex/renderer/components/viewer/ViewerDetailPanel.vue'
import ViewerDetailSection from '@picturex/renderer/components/viewer/ViewerDetailSection.vue'
import PixivAuthorCard from './PixivAuthorCard.vue'
import PixivRemoteThumb from './PixivRemoteThumb.vue'
import PixivWorkComments from './PixivWorkComments.vue'

/**
 * 作品查看器的右侧详情抽屉。
 *
 * 只负责渲染：详情字段、评论状态与本地库命中都由父组件传入，
 * 交互通过事件回传，抽屉内不持有业务状态。
 */
const props = defineProps<{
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
    localTarget: { albumId: string; seq: number } | null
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
}>()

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
    /** 滚动到推荐作品区块附近，交给父组件按需请求 */
    'related-visible': []
}>()

/** 评论输入框内容；由父组件持有，抽屉重开时保留未发送草稿。 */
const commentDraft = defineModel<string>('commentDraft', { default: '' })

/** 推荐作品锚点：进入视口才请求，打开抽屉不立即打上游。 */
const relatedAnchor = ref<HTMLElement | null>(null)

/** 推荐作品可见性观察器。 */
let relatedObserver: IntersectionObserver | null = null

onMounted(() => {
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
})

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
        <div class="pixiv-drawer__section">
            <span class="pixiv-drawer__work">{{ props.title || '—' }}</span>
            <dl class="pixiv-drawer__meta">
                <div class="pixiv-drawer__row">
                    <dt>{{ t('pixiv.panel.author') }}</dt>
                    <dd>{{ props.userName || '—' }}</dd>
                </div>
                <div class="pixiv-drawer__row">
                    <dt>{{ t('pixiv.panel.illustId') }}</dt>
                    <dd class="px-selectable">{{ props.illustId }}</dd>
                </div>
            </dl>
            <p class="pixiv-drawer__line">
                {{
                    t('pixiv.panel.pageOf', {
                        current: props.pageIndex,
                        total: props.pageCount,
                    })
                }}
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
        </div>

        <ViewerDetailSection
            v-if="
                props.detailType ||
                props.detailSize ||
                props.detailPublished ||
                props.detailSeries ||
                props.detailStats
            "
            media
            :title="t('pixiv.detail.section')"
        >
            <dl class="pixiv-drawer__meta">
                <div v-if="props.detailType" class="pixiv-drawer__row">
                    <dt>{{ t('pixiv.detail.type') }}</dt>
                    <dd>{{ props.detailType }}</dd>
                </div>
                <div v-if="props.detailSize" class="pixiv-drawer__row">
                    <dt>{{ t('pixiv.detail.size') }}</dt>
                    <dd class="px-num">{{ props.detailSize }}</dd>
                </div>
                <div v-if="props.detailPublished" class="pixiv-drawer__row">
                    <dt>{{ t('pixiv.detail.published') }}</dt>
                    <dd>{{ props.detailPublished }}</dd>
                </div>
                <div v-if="props.detailSeries" class="pixiv-drawer__row">
                    <dt>{{ t('pixiv.detail.series') }}</dt>
                    <dd>
                        <button
                            type="button"
                            class="pixiv-drawer__link"
                            @click="emit('open-series')"
                        >
                            {{ props.detailSeries }}
                        </button>
                    </dd>
                </div>
            </dl>
            <p v-if="props.detailStats" class="pixiv-drawer__line px-num">
                {{ props.detailStats }}
            </p>
            <p v-if="props.detailDescription" class="pixiv-drawer__line pixiv-drawer__description">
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
        <ViewerDetailSection v-if="props.localSource" media :title="t('pixiv.viewer.localSource')">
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

        <ViewerDetailSection media :title="t('pixiv.panel.pageList')">
            <div class="pixiv-drawer__pages">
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

        <!-- 评论：首屏 20 条，可继续翻页；输入框直接发送顶层评论。本地模式没有评论可读，整块不渲染。 -->
        <PixivWorkComments
            v-if="!props.offline"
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

        <div class="pixiv-drawer__section">
            <ul class="pixiv-drawer__tags">
                <li v-for="tag in props.tags" :key="tag">
                    <button type="button" class="pixiv-drawer__tag" @click="emit('tag', tag)">
                        {{ tag }}
                    </button>
                </li>
            </ul>
            <p v-if="props.tags.length === 0" class="pixiv-drawer__hint">—</p>
        </div>

        <!-- 推荐作品放在信息流末尾：先看作者/标签/简介/评论，滚到底部才请求上游。 -->
        <div ref="relatedAnchor" class="pixiv-drawer__anchor" aria-hidden="true"></div>
        <ViewerDetailSection
            v-if="!props.offline && (props.relatedLoading || props.related.length > 0)"
            media
            :title="t('pixiv.related.title')"
        >
            <p v-if="props.relatedLoading" class="pixiv-drawer__hint">
                {{ t('common.loading') }}
            </p>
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
                            :remote-url="item.thumbUrl"
                            usage="thumb"
                            eager
                            :show-ring="false"
                        />
                    </span>
                    <span class="pixiv-drawer__related-name">{{ item.title }}</span>
                </button>
            </div>
        </ViewerDetailSection>

        <p class="pixiv-drawer__foot">{{ t('pixiv.panel.localOnly') }}</p>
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
    gap: var(--px-space-12);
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

.pixiv-drawer__section {
    display: flex;
    flex-direction: column;
    gap: var(--px-space-8);
    padding: var(--px-space-12);
    border: 1px solid var(--px-color-media-line);
    border-radius: var(--px-radius-16);
    background: var(--px-color-media-glass-inner);
}

html[data-visuals='performance'] .pixiv-drawer__section {
    background: var(--px-color-media-veil-strong);
}

/* 标题本身是「在 Pixiv 打开」的入口：用原生按钮，避免继承按钮组件的最小高度。 */
.pixiv-drawer__work {
    padding: 0;
    border: 0;
    background: transparent;
    color: var(--px-color-media-ink-1);
    font-size: var(--px-font-size-14);
    font-weight: 600;
    line-height: 1.4;
    text-align: start;
    cursor: pointer;
    white-space: normal;
}

.pixiv-drawer__work:hover {
    text-decoration: underline;
}

.pixiv-drawer__meta {
    display: flex;
    margin: 0;
    flex-direction: column;
    gap: var(--px-space-4);
}

.pixiv-drawer__row {
    display: flex;
    align-items: baseline;
    gap: var(--px-space-8);
    font-size: var(--px-font-size-12);
    line-height: 1.5;
}

.pixiv-drawer__row dt {
    flex: 0 0 auto;
    color: var(--px-color-media-ink-2);
}

.pixiv-drawer__row dd {
    margin: 0;
    overflow: hidden;
    color: var(--px-color-media-ink-1);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.pixiv-drawer__line,
.pixiv-drawer__hint,
.pixiv-drawer__foot {
    margin: 0;
    color: var(--px-color-media-ink-2);
    font-size: var(--px-font-size-12);
    line-height: 1.6;
}

.pixiv-drawer__foot {
    margin-top: auto;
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

.pixiv-drawer__related-name {
    display: -webkit-box;
    overflow: hidden;
    color: var(--px-color-media-ink-2);
    font-size: var(--px-font-size-12);
    line-height: var(--px-line-height-tight);
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
}

.pixiv-drawer__tags {
    display: flex;
    margin: 0;
    padding: 0;
    flex-wrap: wrap;
    gap: var(--px-space-4);
    list-style: none;
}

.pixiv-drawer__tag {
    height: 26px;
    padding: 0 var(--px-space-12);
    border: 1px solid var(--px-color-media-line);
    border-radius: var(--px-radius-full);
    background: var(--px-color-media-veil-flat);
    color: inherit;
    cursor: pointer;
    font-family: inherit;
    font-size: var(--px-font-size-12);
}

.pixiv-drawer__tag:hover {
    border-color: var(--px-color-brand);
}

.pixiv-drawer__tags :deep(.ant-tag) {
    display: inline-flex;
    margin: 0;
    align-items: baseline;
    gap: var(--px-space-4);
    border: 1px solid var(--px-color-media-line);
    border-radius: var(--px-radius-8);
    background: transparent;
    color: var(--px-color-media-ink-1);
    font-size: var(--px-font-size-12);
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
</style>
