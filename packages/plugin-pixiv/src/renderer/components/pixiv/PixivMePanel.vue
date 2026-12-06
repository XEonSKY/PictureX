<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import type { PixivOnlineWork, PixivUserBrief } from '@picturex/contracts'
import { PxButton, PxEmpty, PxSegmented, PxStatePanel } from '@picturex/ui'
import PixivRemoteThumb from './PixivRemoteThumb.vue'
import PixivWorkGrid from './PixivWorkGrid.vue'
import { cardFromOnline, type PixivCardItem } from './pixiv-card'
import { listMyPixivBookmarks, listPixivFollowers, listPixivFollowing } from '../../api/pixiv'
import { readPixivHistory, type PixivHistoryEntry } from '../../lib/pixiv-history'
import { t } from '@picturex/renderer/lib/i18n'
import type { PixivViewerQueueItem, PixivWorkOpenRequest } from '../../lib/pixiv-viewer'
import { describeIpcError } from '@picturex/renderer/lib/ipc-error'

/** 主页页签。 */
type MeTab = 'bookmarks' | 'following' | 'followers' | 'history'

/** 组件事件。 */
const props = withDefaults(
    defineProps<{
        /** 进入时默认页签 */
        initialTab?: MeTab
    }>(),
    { initialTab: 'bookmarks' },
)

const emit = defineEmits<{
    /** 返回作品库 */
    back: []
    /** 打开作品查看器 */
    select: [request: PixivWorkOpenRequest]
    /** 打开作者页 */
    author: [author: { userId: string; userName: string; online: boolean }]
}>()

/** 当前页签。 */
const tab = ref<MeTab>(props.initialTab)
/** 页签选项：收藏 / 关注 / 粉丝 / 历史。 */
const tabItems = computed(() => tabs.map((item) => ({ label: item.label, value: item.key })))

/** 收藏可见性。 */
const restrict = ref<'public' | 'private'>('public')

/** 收藏作品。 */
const bookmarks = ref<PixivOnlineWork[]>([])
/** 收藏下一页游标。 */
const bookmarkCursor = ref<string | null>(null)

/** 关注/粉丝用户。 */
const users = ref<PixivUserBrief[]>([])
/** 用户下一页游标。 */
const userCursor = ref<string | null>(null)

/** 浏览历史。 */
const history = ref<PixivHistoryEntry[]>([])

/** 加载中。 */
const loading = ref(false)
/** 追加加载中。 */
const loadingMore = ref(false)
/** 错误。 */
const error = ref<string | null>(null)

/** 收藏卡片。 */
const cards = computed<PixivCardItem[]>(() => bookmarks.value.map(cardFromOnline))

/** 页签配置。 */
const tabs: { key: MeTab; label: string }[] = [
    { key: 'bookmarks', label: t('pixiv.me.bookmarks') },
    { key: 'following', label: t('pixiv.me.following') },
    { key: 'followers', label: t('pixiv.me.followers') },
    { key: 'history', label: t('pixiv.me.history') },
]

/**
 * 读取当前页签第一页。
 *
 * @returns 无
 */
async function load(): Promise<void> {
    loading.value = true
    error.value = null
    users.value = []
    bookmarks.value = []
    userCursor.value = null
    bookmarkCursor.value = null
    try {
        if (tab.value === 'bookmarks') {
            const page = await listMyPixivBookmarks({ restrict: restrict.value })
            bookmarks.value = page.items
            bookmarkCursor.value = page.nextCursor
        } else if (tab.value === 'following' || tab.value === 'followers') {
            const page =
                tab.value === 'following' ? await listPixivFollowing() : await listPixivFollowers()
            users.value = page.items
            userCursor.value = page.nextCursor
        } else {
            history.value = readPixivHistory()
        }
    } catch (caught) {
        error.value = describeIpcError(caught, t('common.error'))
    } finally {
        loading.value = false
    }
}

/**
 * 追加当前页签下一页。
 *
 * @returns 无
 */
async function loadMore(): Promise<void> {
    if (loadingMore.value) {
        return
    }
    loadingMore.value = true
    try {
        if (tab.value === 'bookmarks' && bookmarkCursor.value) {
            const page = await listMyPixivBookmarks({
                restrict: restrict.value,
                cursor: bookmarkCursor.value,
            })
            bookmarks.value = [...bookmarks.value, ...page.items]
            bookmarkCursor.value = page.nextCursor
        } else if ((tab.value === 'following' || tab.value === 'followers') && userCursor.value) {
            const page =
                tab.value === 'following'
                    ? await listPixivFollowing({ cursor: userCursor.value })
                    : await listPixivFollowers({ cursor: userCursor.value })
            users.value = [...users.value, ...page.items]
            userCursor.value = page.nextCursor
        }
    } catch (caught) {
        error.value = describeIpcError(caught, t('common.error'))
    } finally {
        loadingMore.value = false
    }
}

/**
 * 把收藏作品映射成查看器队列。
 *
 * @returns 队列
 */
function bookmarkQueue(): PixivViewerQueueItem[] {
    return bookmarks.value.map((work) => ({
        illustId: work.illustId,
        title: work.title,
        userName: work.userName,
        userId: work.userId ?? '',
        thumbUrl: work.thumbUrl,
        pageCount: work.pageCount,
        isUgoira: work.isUgoira,
        tags: [...work.tags],
    }))
}

/**
 * 打开收藏作品。
 *
 * @param item 被点击的卡片
 * @returns 无
 */
function openBookmark(item: PixivCardItem): void {
    const index = bookmarks.value.findIndex((work) => work.illustId === item.illustId)
    if (index < 0) {
        return
    }
    emit('select', {
        illustId: item.illustId,
        queue: bookmarkQueue(),
        index,
        hasMore: bookmarkCursor.value !== null,
        loadMore:
            bookmarkCursor.value === null
                ? null
                : async () => {
                      await loadMore()
                      return bookmarkQueue()
                  },
    })
}

/**
 * 打开历史作品。
 *
 * @param entry 历史条目
 * @returns 无
 */
function openHistory(entry: PixivHistoryEntry): void {
    const queue: PixivViewerQueueItem[] = history.value.map((item) => ({
        illustId: item.illustId,
        title: item.title,
        userName: item.userName,
        userId: '',
        thumbUrl: item.thumbUrl,
        pageCount: item.pageCount,
        isUgoira: item.isUgoira,
        tags: [],
    }))
    const index = history.value.findIndex((item) => item.illustId === entry.illustId)
    if (index < 0) {
        return
    }
    emit('select', {
        illustId: entry.illustId,
        queue,
        index,
        hasMore: false,
        loadMore: null,
    })
}

/**
 * 切换收藏可见性。
 *
 * @param value public / private
 * @returns 无
 */
function changeRestrict(value: 'public' | 'private'): void {
    if (value === restrict.value) {
        return
    }
    restrict.value = value
    void load()
}

watch(tab, () => {
    void load()
})

watch(
    () => props.initialTab,
    (value) => {
        if (value !== tab.value) {
            tab.value = value
        }
    },
)

onMounted(() => {
    void load()
})
</script>

<template>
    <section class="me">
        <header class="me__head">
            <button
                type="button"
                class="me__back"
                :aria-label="t('common.back')"
                @click="emit('back')"
            >
                ←
            </button>
            <h2 class="me__title">{{ t('pixiv.me.title') }}</h2>
            <PxSegmented
                class="me__tabs"
                size="sm"
                :model-value="tab"
                :items="tabItems"
                :label="t('pixiv.me.title')"
                @update:model-value="tab = $event as MeTab"
            />
            <div v-if="tab === 'bookmarks'" class="me__restrict" role="group">
                <button
                    type="button"
                    class="me__restrict-btn"
                    :class="{ 'me__restrict-btn--active': restrict === 'public' }"
                    @click="changeRestrict('public')"
                >
                    {{ t('pixiv.me.public') }}
                </button>
                <button
                    type="button"
                    class="me__restrict-btn"
                    :class="{ 'me__restrict-btn--active': restrict === 'private' }"
                    @click="changeRestrict('private')"
                >
                    {{ t('pixiv.me.private') }}
                </button>
            </div>
        </header>

        <PxStatePanel v-if="loading" tone="loading" :title="t('common.loading')" />
        <PxStatePanel
            v-else-if="error"
            :retry-text="t('common.retry')"
            tone="error"
            :title="t('common.error')"
            :message="error"
            @retry="load"
        />

        <template v-else-if="tab === 'bookmarks'">
            <div v-if="bookmarks.length === 0" class="me__empty">
                <PxEmpty icon="star" :description="t('pixiv.me.bookmarksEmpty')" />
            </div>
            <div v-else v-px-scrollbar class="me__scroll">
                <PixivWorkGrid :items="cards" layout="masonry" @select="openBookmark" />
                <div v-if="bookmarkCursor" class="me__more">
                    <PxButton size="small" :loading="loadingMore" @click="loadMore">
                        {{ t('common.loadMore') }}
                    </PxButton>
                </div>
            </div>
        </template>

        <template v-else-if="tab === 'following' || tab === 'followers'">
            <div v-if="users.length === 0" class="me__empty">
                <PxEmpty icon="picture" :description="t('pixiv.me.usersEmpty')" />
            </div>
            <div v-else v-px-scrollbar class="me__scroll">
                <ul class="me__users">
                    <li v-for="user in users" :key="user.userId">
                        <button
                            type="button"
                            class="me__user"
                            @click="
                                emit('author', {
                                    userId: user.userId,
                                    userName: user.userName,
                                    online: true,
                                })
                            "
                        >
                            <span class="me__avatar">
                                <PixivRemoteThumb
                                    :remote-url="user.avatarUrl"
                                    usage="avatar"
                                    :retry-label="t('pixiv.thumb.retry')"
                                >
                                    <template #fallback>
                                        <span class="me__initial">{{
                                            user.userName.slice(0, 1)
                                        }}</span>
                                    </template>
                                </PixivRemoteThumb>
                            </span>
                            <span class="me__user-text">
                                <span class="me__user-name">{{ user.userName }}</span>
                                <span v-if="user.account" class="me__user-account">
                                    @{{ user.account }}
                                </span>
                            </span>
                        </button>
                    </li>
                </ul>
                <div v-if="userCursor" class="me__more">
                    <PxButton size="small" :loading="loadingMore" @click="loadMore">
                        {{ t('common.loadMore') }}
                    </PxButton>
                </div>
            </div>
        </template>

        <template v-else>
            <div v-if="history.length === 0" class="me__empty">
                <PxEmpty icon="picture" :description="t('pixiv.me.historyEmpty')" />
            </div>
            <div v-else v-px-scrollbar class="me__scroll">
                <ul class="me__users">
                    <li v-for="entry in history" :key="entry.illustId">
                        <button type="button" class="me__user" @click="openHistory(entry)">
                            <span class="me__avatar me__avatar--cover">
                                <PixivRemoteThumb
                                    :remote-url="entry.thumbUrl"
                                    usage="cover"
                                    :retry-label="t('pixiv.thumb.retry')"
                                />
                            </span>
                            <span class="me__user-text">
                                <span class="me__user-name">{{ entry.title }}</span>
                                <span class="me__user-account">{{ entry.userName }}</span>
                            </span>
                        </button>
                    </li>
                </ul>
            </div>
        </template>
    </section>
</template>

<style scoped>
.me {
    display: flex;
    flex: 1;
    min-width: 0;
    min-height: 0;
    flex-direction: column;
    gap: var(--px-space-12);
    overflow: hidden;
}

.me__head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--px-space-12);
    padding: var(--px-space-12) var(--px-space-16);
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-20);
    background: var(--px-color-bg-1);
}

.me__back {
    width: 32px;
    height: 32px;
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-8);
    background: var(--px-color-bg-2);
    color: var(--px-color-text-1);
    cursor: pointer;
}

.me__title {
    margin: 0;
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-18);
    font-weight: var(--px-font-weight-bold);
}

.me__tab,
.me__restrict-btn {
    height: 30px;
    padding: 0 var(--px-space-12);
    border: 1px solid transparent;
    border-radius: var(--px-radius-full);
    background: transparent;
    color: var(--px-color-text-2);
    cursor: pointer;
    font-family: inherit;
    font-size: var(--px-font-size-14);
}

.me__tab--active,
.me__restrict-btn--active {
    border-color: var(--px-color-brand);
    background: color-mix(in srgb, var(--px-color-brand) 10%, transparent);
    color: var(--px-color-brand);
}

.me__restrict {
    display: flex;
    gap: var(--px-space-4);
    margin-inline-start: auto;
}

.me__scroll {
    display: flex;
    flex: 1;
    min-height: 0;
    flex-direction: column;
    gap: var(--px-space-12);
    overflow-y: auto;
    padding-inline-end: var(--px-space-4);
}

.me__empty {
    display: flex;
    flex: 1;
    align-items: center;
    justify-content: center;
}

.me__more {
    display: flex;
    justify-content: center;
    padding-block: var(--px-space-8);
}

.me__users {
    display: flex;
    margin: 0;
    padding: 0;
    flex-direction: column;
    gap: var(--px-space-4);
    list-style: none;
}

.me__user {
    display: flex;
    width: 100%;
    align-items: center;
    gap: var(--px-space-12);
    padding: var(--px-space-8);
    border: 1px solid transparent;
    border-radius: var(--px-radius-12);
    background: transparent;
    color: inherit;
    cursor: pointer;
    font-family: inherit;
    text-align: start;
}

.me__user:hover {
    border-color: var(--px-color-border-subtle);
    background: var(--px-color-bg-2);
}

.me__avatar {
    position: relative;
    display: flex;
    width: 40px;
    height: 40px;
    flex: 0 0 40px;
    align-items: center;
    justify-content: center;
    overflow: hidden;
    border-radius: var(--px-radius-12);
    background: var(--px-color-bg-3);
}

.me__initial {
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-14);
    font-weight: var(--px-font-weight-bold);
}

.me__user-text {
    display: flex;
    min-width: 0;
    flex-direction: column;
    gap: 2px;
}

.me__user-name {
    overflow: hidden;
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-14);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.me__user-account {
    overflow: hidden;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    text-overflow: ellipsis;
    white-space: nowrap;
}
</style>
