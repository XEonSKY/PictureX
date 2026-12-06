<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { PixivAuthorSummary, PixivTagSummary } from '@picturex/contracts'
import { PxButton, PxEmpty, PxIcon, PxInput, PxSegmented, PxStatePanel } from '@picturex/ui'
import PixivRemoteThumb from './PixivRemoteThumb.vue'
import { listPixivAuthors, listPixivTags } from '../../api/pixiv'
import { t } from '@picturex/renderer/lib/i18n'
import { describeIpcError } from '@picturex/renderer/lib/ipc-error'

/**
 * 组件属性。
 *
 * 标签代表图有两种地址：`coverLocalUrl` 是 `pxcache` 签名地址，只能当本地图直接用；
 * `coverRemoteUrl` 才是需要经引擎代理的上游地址。混用会把签名地址再代理一次，必然被白名单拒绝。
 */
const props = defineProps<{
    /** 当前选中的作者用户 ID；空字符串表示不筛选 */
    authorId: string
    /** 当前选中的标签；空字符串表示不筛选 */
    tag: string
    /** 外部刷新信号，递增即重新读取两侧列表 */
    revision: number
    /** 数据来源：本地模式只显示本地代表图，在线模式显示推荐图 */
    source: 'local' | 'online'
}>()

/** 组件事件。 */
const emit = defineEmits<{
    /** 选中作者；`online` 为 false 表示只有本地数据的 `name:` 键 */
    'select-author': [author: { userId: string; userName: string; online: boolean }]
    /** 选中标签 */
    'select-tag': [tag: string]
}>()

/** 作者列表。 */
const authors = ref<PixivAuthorSummary[]>([])
/** 作者完整总数。 */
const authorTotal = ref(0)
/** 作者下一页游标。 */
const authorCursor = ref<string | null>(null)
/** 标签列表。 */
const tags = ref<PixivTagSummary[]>([])
/** 标签完整总数。 */
const tagTotal = ref(0)
/** 标签下一页游标。 */
const tagCursor = ref<string | null>(null)
/** 加载中。 */
const loading = ref(true)
/** 追加加载中。 */
const loadingMore = ref(false)
/** 失败文案。 */
const error = ref<string | null>(null)
/** 当前页签。 */
const tab = ref<'authors' | 'tags'>('authors')
/** 标签搜索关键词。 */
const tagSearch = ref('')
/** 标签搜索防抖定时器。 */
let tagSearchTimer: number | undefined

/** 当前页签是否已有内容。 */
const currentEmpty = computed<boolean>(() =>
    tab.value === 'authors' ? authors.value.length === 0 : tags.value.length === 0,
)

/** 当前页签的完整总数：接口给了总数但本页没返回条目时，用它说明不是真的空。 */
const currentTotal = computed<number>(() =>
    tab.value === 'authors' ? authorTotal.value : tagTotal.value,
)

/** 当前页签是否还有下一页。 */
const hasMore = computed<boolean>(() =>
    tab.value === 'authors' ? authorCursor.value !== null : tagCursor.value !== null,
)

/**
 * 页签文案：带上完整总数，切页签前就能看出两边各有多少。
 *
 * @param key 页签键
 * @returns 本地化文案
 */
/** 页签选项：作者 / 标签。 */
const filterTabs = computed(() => [
    { label: tabLabel('authors'), value: 'authors' },
    { label: tabLabel('tags'), value: 'tags' },
])

function tabLabel(key: 'authors' | 'tags'): string {
    const count = key === 'authors' ? authorTotal.value : tagTotal.value
    const name = key === 'authors' ? t('pixiv.filter.authors') : t('pixiv.filter.tags')
    return count > 0 ? t('pixiv.filter.tabCount', { name, count }) : name
}

/**
 * 读取作者与标签的第一页。
 *
 * @returns 无
 */
async function load(): Promise<void> {
    loading.value = true
    error.value = null
    try {
        const [authorPage, tagPage] = await Promise.all([listPixivAuthors(), listPixivTags()])
        authors.value = authorPage.items
        authorTotal.value = authorPage.total
        authorCursor.value = authorPage.nextCursor
        tags.value = tagPage.items
        tagTotal.value = tagPage.total
        tagCursor.value = tagPage.nextCursor
    } catch (caught) {
        error.value = describeIpcError(caught, t('common.error'))
    } finally {
        loading.value = false
    }
}

/**
 * 追加当前页签的下一页。
 *
 * @returns 无
 */
async function loadMore(): Promise<void> {
    if (loadingMore.value) {
        return
    }
    loadingMore.value = true
    try {
        if (tab.value === 'authors') {
            const page = await listPixivAuthors({ cursor: authorCursor.value ?? undefined })
            authors.value = [...authors.value, ...page.items]
            authorTotal.value = page.total
            authorCursor.value = page.nextCursor
        } else {
            const page = await listPixivTags({
                ...(tagSearch.value.trim() ? { search: tagSearch.value.trim() } : {}),
                ...(tagCursor.value ? { cursor: tagCursor.value } : {}),
            })
            tags.value = [...tags.value, ...page.items]
            tagTotal.value = page.total
            tagCursor.value = page.nextCursor
        }
    } catch (caught) {
        error.value = describeIpcError(caught, t('common.error'))
    } finally {
        loadingMore.value = false
    }
}

/**
 * 按关键词重新拉取标签第一页。
 *
 * @param keyword 搜索词；空字符串表示恢复完整列表
 * @returns 无
 */
async function searchTags(keyword: string): Promise<void> {
    loading.value = true
    error.value = null
    try {
        const page = await listPixivTags({
            ...(keyword.trim() ? { search: keyword.trim() } : {}),
            limit: 60,
        })
        tags.value = page.items
        tagTotal.value = page.total
        tagCursor.value = page.nextCursor
    } catch (caught) {
        error.value = describeIpcError(caught, t('common.error'))
    } finally {
        loading.value = false
    }
}

/**
 * 标签搜索输入：250ms 防抖后请求第一页。
 *
 * @returns 无
 */
function onTagSearchInput(): void {
    if (tagSearchTimer !== undefined) {
        window.clearTimeout(tagSearchTimer)
    }
    tagSearchTimer = window.setTimeout(() => {
        tagSearchTimer = undefined
        void searchTags(tagSearch.value)
    }, 250)
}

/**
 * 列表滚到底部时自动补页。
 *
 * 侧栏是窄列，作者与标签都可能上千条，滚到底才补一页比手动点「加载更多」顺手；
 * 按钮保留成失败后的显式重试入口。
 *
 * @param event 滚动事件
 * @returns 无
 */
function onListScroll(event: Event): void {
    const node = event.currentTarget as HTMLElement
    if (!hasMore.value || loadingMore.value) {
        return
    }
    if (node.scrollHeight - node.scrollTop - node.clientHeight <= 240) {
        void loadMore()
    }
}

/**
 * 作者头像回退字符：昵称首字。
 *
 * @param name 作者昵称
 * @returns 一个字符；昵称为空时为空串
 */
function initial(name: string): string {
    const first = name.trim().slice(0, 1)
    return first === '' ? '' : first.toUpperCase()
}

/**
 * 选中作者并通知宿主；键可能是 `name:<昵称>` 的仅本地键。
 *
 * @param author 作者聚合
 * @returns 无
 */
function pickAuthor(author: PixivAuthorSummary): void {
    emit('select-author', {
        userId: author.userId,
        userName: author.userName,
        online: author.online,
    })
}

/**
 * 选中标签并通知宿主。
 *
 * @param entry 标签聚合
 * @returns 无
 */
function pickTag(entry: PixivTagSummary): void {
    emit('select-tag', entry.tag)
}

watch(
    () => props.revision,
    () => {
        void load()
    },
)

onMounted(() => {
    void load()
})

onBeforeUnmount(() => {
    if (tagSearchTimer !== undefined) {
        window.clearTimeout(tagSearchTimer)
        tagSearchTimer = undefined
    }
})
</script>

<template>
    <section class="filters" :aria-label="t('pixiv.filter.title')">
        <PxSegmented
            class="filters__tabs"
            size="sm"
            :model-value="tab"
            :items="filterTabs"
            :label="t('pixiv.filter.title')"
            @update:model-value="tab = $event === 'tags' ? 'tags' : 'authors'"
        />

        <!-- 标签页才有搜索：作者与标签共用同一个侧栏，但标签数量更大。 -->
        <div v-if="tab === 'tags'" class="filters__search">
            <PxInput
                v-model="tagSearch"
                size="small"
                :placeholder="t('pixiv.filter.tagSearch')"
                @update:model-value="onTagSearchInput"
            />
        </div>

        <PxStatePanel
            v-if="error && currentEmpty"
            :retry-text="t('common.retry')"
            tone="error"
            :title="t('common.error')"
            :message="error"
            @retry="load"
        />
        <PxStatePanel v-else-if="loading" tone="loading" :title="t('common.loading')" />
        <template v-else-if="!currentEmpty">
            <div v-px-scrollbar class="filters__list" @scroll.passive="onListScroll">
                <template v-if="tab === 'authors'">
                    <button
                        v-for="author in authors"
                        :key="author.userId"
                        type="button"
                        class="filters__row"
                        :class="{ 'filters__row--active': author.userId === props.authorId }"
                        :title="author.userName"
                        @click="pickAuthor(author)"
                    >
                        <!-- 头像来自上游 pximg，必须经代理后再展示；失败退到昵称首字。 -->
                        <span class="filters__avatar">
                            <PixivRemoteThumb
                                :local-url="author.avatarLocalUrl"
                                :remote-url="author.avatarUrl"
                                usage="avatar"
                                :retry-label="t('pixiv.thumb.retry')"
                            >
                                <template #fallback>
                                    <span v-if="initial(author.userName)" class="filters__initial">
                                        {{ initial(author.userName) }}
                                    </span>
                                    <PxIcon v-else name="picture" :size="14" />
                                </template>
                            </PixivRemoteThumb>
                        </span>
                        <span class="filters__text">
                            <span class="filters__name">
                                <span class="filters__label" :title="author.userName">
                                    {{ author.userName }}
                                </span>
                                <span v-if="!author.online" class="filters__badge">
                                    {{ t('pixiv.filter.localOnly') }}
                                </span>
                            </span>
                            <span class="filters__meta">
                                {{ t('pixiv.filter.works', { count: author.works }) }}
                                &middot;
                                {{ t('pixiv.filter.pages', { count: author.localPages }) }}
                            </span>
                        </span>
                    </button>
                </template>
                <template v-else>
                    <!-- 标签与图库共用胶囊读法：原文 + 作品数，不再放代表图。 -->
                    <div class="filters__tags">
                        <button
                            v-for="entry in tags"
                            :key="entry.tag"
                            type="button"
                            class="filters__tag"
                            :class="{ 'filters__tag--active': entry.tag === props.tag }"
                            :title="entry.translatedName || entry.tag"
                            @click="pickTag(entry)"
                        >
                            <span class="filters__tag-cover">
                                <PixivRemoteThumb
                                    :local-url="
                                        props.source === 'local' ? entry.coverLocalUrl : null
                                    "
                                    :remote-url="
                                        props.source === 'online' ? entry.coverRemoteUrl : null
                                    "
                                    usage="cover"
                                    :show-ring="false"
                                >
                                    <template #fallback>
                                        <PxIcon name="tag" :size="12" />
                                    </template>
                                </PixivRemoteThumb>
                            </span>
                            <span class="filters__tag-name">{{ entry.tag }}</span>
                            <span class="filters__tag-count">{{ entry.works }}</span>
                        </button>
                    </div>
                </template>
                <div v-if="hasMore" class="filters__more">
                    <PxButton size="small" :loading="loadingMore" @click="loadMore">
                        {{ t('pixiv.filter.more') }}
                    </PxButton>
                </div>
            </div>
        </template>
        <!-- 接口给了总数但本页没有条目：说明清楚并给重试，而不是静默显示为「还没有数据」。 -->
        <div v-else-if="currentTotal > 0" class="filters__partial">
            <PxEmpty
                :icon="tab === 'authors' ? 'picture' : 'tag'"
                :description="
                    tab === 'authors'
                        ? t('pixiv.filter.authorsPartial', { count: currentTotal })
                        : t('pixiv.filter.tagsPartial', { count: currentTotal })
                "
                :hint="t('pixiv.filter.partialHint')"
            >
                <PxButton size="small" :loading="loading" @click="load">
                    {{ t('common.retry') }}
                </PxButton>
            </PxEmpty>
        </div>
        <PxEmpty
            v-else
            :icon="tab === 'authors' ? 'picture' : 'tag'"
            :description="
                tab === 'authors' ? t('pixiv.filter.authorsEmpty') : t('pixiv.filter.tagsEmpty')
            "
        />
    </section>
</template>

<style scoped>
.filters {
    display: flex;
    flex: 1;
    min-height: 0;
    flex-direction: column;
    gap: var(--px-space-8);
}

/* 页签只靠文字颜色与下划线区分，不做胶囊底色，避免侧栏里出现第二层卡片。 */
.filters__tab--active {
    color: var(--px-color-brand);
}

.filters__search {
    display: flex;
    flex: 0 0 auto;
}

.filters__list {
    display: flex;
    min-height: 0;
    flex-direction: column;
    gap: var(--px-space-2);
    overflow-x: hidden;
    overflow-y: auto;
    padding-inline-end: var(--px-space-4);
}

.filters__tags {
    display: flex;
    flex-wrap: wrap;
    align-content: flex-start;
    gap: var(--px-space-8);
    padding: var(--px-space-4);
}

/* 与图库标签云同一档：30px 胶囊、代表图 + 原文 + 计数。 */
.filters__tag {
    display: inline-flex;
    max-width: 100%;
    height: 30px;
    align-items: center;
    gap: var(--px-space-8);
    padding: 0 var(--px-space-12) 0 var(--px-space-4);
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-full);
    background: var(--px-color-bg-1);
    color: var(--px-color-text-1);
    cursor: pointer;
    font-family: inherit;
    font-size: var(--px-font-size-14);
    transition:
        border-color var(--px-motion-fast) var(--px-ease-standard),
        background var(--px-motion-fast) var(--px-ease-standard);
}

.filters__tag:hover {
    border-color: var(--px-color-brand);
    background: var(--px-color-bg-2);
}

.filters__tag--active {
    border-color: var(--px-color-brand);
    background: color-mix(in srgb, var(--px-color-brand) 10%, var(--px-color-bg-1));
    color: var(--px-color-brand);
}

.filters__tag-cover {
    position: relative;
    display: flex;
    width: 22px;
    height: 22px;
    flex: 0 0 22px;
    align-items: center;
    justify-content: center;
    overflow: hidden;
    border-radius: var(--px-radius-full);
    background: var(--px-color-bg-3);
    color: var(--px-color-text-4);
}

.filters__tag-name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.filters__tag-count {
    flex: 0 0 auto;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    font-variant-numeric: tabular-nums;
}

.filters__row {
    display: flex;
    align-items: center;
    gap: var(--px-space-8);
    padding: var(--px-space-8);
    border: 1px solid transparent;
    border-radius: var(--px-radius-12);
    background: transparent;
    color: inherit;
    text-align: start;
    cursor: pointer;
}

.filters__row:hover {
    background: var(--px-color-bg-2);
}

.filters__row--active {
    border-color: var(--px-color-brand);
    background: var(--px-color-bg-2);
}

.filters__row:focus-visible {
    outline: 2px solid var(--px-color-brand);
    outline-offset: -2px;
}

/* 作者头像与标签代表图统一为圆角方形：同一 32px 尺寸，视觉上保持同一套圆角语言。 */
.filters__avatar {
    position: relative;
    display: flex;
    width: 32px;
    height: 32px;
    flex: 0 0 32px;
    align-items: center;
    justify-content: center;
    overflow: hidden;
    border-radius: var(--px-radius-8);
    background: var(--px-color-bg-3);
    color: var(--px-color-text-4);
}

.filters__avatar--tag {
    border-radius: var(--px-radius-8);
}

.filters__initial {
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    font-weight: var(--px-font-weight-bold);
    line-height: 1;
}

/* 译名跟在原文后面，过长时先压译名而不是截断原文。 */
.filters__translated {
    overflow: hidden;
    flex: 0 1 auto;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.filters__row--tag .filters__text {
    padding-inline-start: var(--px-space-4);
}

.filters__text {
    display: flex;
    min-width: 0;
    flex: 1;
    flex-direction: column;
    gap: var(--px-space-2);
}

.filters__name {
    display: flex;
    min-width: 0;
    align-items: center;
    gap: var(--px-space-4);
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-14);
}

.filters__label {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

/* 「仅本地」徽标：这类作者没有上游 ID，只能看本地作品。 */
.filters__badge {
    flex: 0 0 auto;
    padding: 0 var(--px-space-4);
    border-radius: var(--px-radius-4);
    background: var(--px-color-bg-3);
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    font-variant-numeric: tabular-nums;
    line-height: 18px;
}

/* 总数与条目数不一致时的说明块：居中但不抢列表视线。 */
.filters__partial {
    display: flex;
    flex: 1;
    min-height: 0;
    align-items: center;
    justify-content: center;
    padding: var(--px-space-16) var(--px-space-8);
}

.filters__meta {
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    font-variant-numeric: tabular-nums;
}

.filters__more {
    display: flex;
    justify-content: center;
    padding-block: var(--px-space-8);
}
</style>
