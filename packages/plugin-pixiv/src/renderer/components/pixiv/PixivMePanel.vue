<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import type { PixivMe, PixivOnlineWork, PixivUserBrief } from '@picturex/contracts'
import {
    PxButton,
    PxEmpty,
    PxIcon,
    PxIconButton,
    PxSegmented,
    PxSkeleton,
    PxStatePanel,
} from '@xeonsky/app-ui'
import PixivAvatar from './PixivAvatar.vue'
import PixivRemoteThumb from './PixivRemoteThumb.vue'
import PixivWorkGrid from './PixivWorkGrid.vue'
import { cardFromOnline, type PixivCardItem } from './pixiv-card'
import {
    getPixivMe,
    listMyPixivBookmarks,
    listPixivBookmarkTags,
    listPixivFollowers,
    listPixivFollowing,
} from '../../api/pixiv'
import { usePixivProfile } from '../../lib/pixiv-profile'
import { readPixivHistory, type PixivHistoryEntry } from '../../lib/pixiv-history'
import { t } from '@picturex/renderer/lib/i18n'
import type { PixivViewerQueueItem, PixivWorkOpenRequest } from '../../lib/pixiv-viewer'
import { describeIpcError } from '@picturex/renderer/lib/ipc-error'

/** 主页页签。 */
type MeTab = 'bookmarks' | 'following' | 'followers' | 'history'

/** 组件属性。 */
const props = withDefaults(
    defineProps<{
        /** 进入时默认页签 */
        initialTab?: MeTab
        /** 是否已登录 Pixiv；未登录时不请求账号资料，头部只给登录说明 */
        configured?: boolean
    }>(),
    { initialTab: 'bookmarks', configured: true },
)

/** 组件事件。 */
const emit = defineEmits<{
    /** 返回作品库 */
    back: []
    /** 打开作品查看器 */
    select: [request: PixivWorkOpenRequest]
    /** 打开作者页 */
    author: [author: { userId: string; userName: string; online: boolean }]
    /** 空态里的「去作品库」入口 */
    browse: []
}>()

/** 当前页签。 */
const tab = ref<MeTab>(props.initialTab)
/** 页签选项：收藏 / 关注 / 粉丝 / 历史。 */
const tabItems = computed(() => tabs.map((item) => ({ label: item.label, value: item.key })))

/** 收藏可见性选项。 */
const restrictItems = computed(() => [
    { label: t('pixiv.me.public'), value: 'public' },
    { label: t('pixiv.me.private'), value: 'private' },
])

/** 收藏可见性。 */
const restrict = ref<'public' | 'private'>('public')

/** 收藏作品。 */
const bookmarks = ref<PixivOnlineWork[]>([])
/** 收藏标签筛选条。 */
const bookmarkTags = ref<{ name: string; count: number }[]>([])
/** 当前选中的收藏标签；空串表示全部。 */
const activeTag = ref('')

/**
 * 切换收藏标签筛选并重读第一页。
 *
 * @param tag 标签名；空串表示全部
 * @returns 无
 */
function selectTag(tag: string): void {
    if (tag === activeTag.value) {
        return
    }
    activeTag.value = tag
    void load()
}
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

/**
 * 账号资料：头部封面、头像、@账号与统计都来自这一份数据。
 *
 * 与页头账号卡共用同一个接口与缓存，未登录时不发请求。
 */
const {
    profile: me,
    loading: profileLoading,
    error: profileError,
    reload: reloadProfile,
} = usePixivProfile<PixivMe>({
    enabled: () => props.configured,
    load: () => getPixivMe(),
    describeError: () => t('pixiv.me.profileFailed'),
})

/** 头部昵称：资料优先，缺失时给占位而不是空白。 */
const displayName = computed<string>(() => me.value?.userName || t('pixiv.account.unnamed'))

/** 上游账号（@handle）；未返回时为空串。 */
const account = computed<string>(() => me.value?.account ?? '')

/** 头部头像地址。 */
const avatarUrl = computed<string | null>(() => me.value?.avatarUrl ?? null)
/** 已落盘的头像签名地址。 */
const avatarLocalUrl = computed<string | null>(() => me.value?.avatarLocalUrl ?? null)
/** 封面原始地址。 */
const coverUrl = computed<string | null>(() => me.value?.coverUrl ?? null)
/** 已落盘的封面签名地址。 */
const coverLocalUrl = computed<string | null>(() => me.value?.coverLocalUrl ?? null)

/**
 * 统计条目：关注 / 粉丝 / 作品。
 *
 * 上游未返回的字段直接省略，不用 0 冒充；作品数为 0 时同样不展示。
 */
const profileStats = computed<{ key: string; value: number; label: string }[]>(() => {
    const source = me.value
    if (!source) {
        return []
    }
    const items: { key: string; value: number; label: string }[] = []
    if (source.followingCount !== null) {
        items.push({
            key: 'following',
            value: source.followingCount,
            label: t('pixiv.account.followingLabel'),
        })
    }
    if (source.followerCount !== null) {
        items.push({
            key: 'followers',
            value: source.followerCount,
            label: t('pixiv.account.followerLabel'),
        })
    }
    if (source.totalWorks > 0) {
        items.push({
            key: 'works',
            value: source.totalWorks,
            label: t('pixiv.account.worksLabel'),
        })
    }
    return items
})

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
            if (bookmarkTags.value.length === 0) {
                try {
                    bookmarkTags.value = (await listPixivBookmarkTags()).items
                } catch {
                    bookmarkTags.value = []
                }
            }
            const page = await listMyPixivBookmarks({
                restrict: restrict.value,
                ...(activeTag.value === '' ? {} : { tag: activeTag.value }),
            })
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
                ...(activeTag.value === '' ? {} : { tag: activeTag.value }),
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

// 登录态变化时重读账号资料：退出登录后头部回到未登录说明。
watch(
    () => props.configured,
    () => {
        void reloadProfile()
    },
)

onMounted(() => {
    void load()
    void reloadProfile()
})
</script>

<template>
    <section class="me">
        <header class="me__head">
            <PxIconButton :label="t('common.back')" size="small" @click="emit('back')">
                <PxIcon name="back" :size="16" />
            </PxIconButton>
            <h2 class="me__title">{{ t('pixiv.me.title') }}</h2>
            <PxSegmented
                class="me__tabs"
                size="sm"
                :model-value="tab"
                :items="tabItems"
                :label="t('pixiv.me.title')"
                @update:model-value="tab = $event as MeTab"
            />
            <PxSegmented
                v-if="tab === 'bookmarks'"
                class="me__restrict"
                size="sm"
                :model-value="restrict"
                :items="restrictItems"
                :label="t('pixiv.me.restrict')"
                @update:model-value="changeRestrict($event as 'public' | 'private')"
            />
        </header>

        <!-- 账号头部：封面 + 头像 + @账号 + 统计；缺失字段逐项隐藏，不用 0 或空块冒充。 -->
        <section class="me__profile" :aria-label="t('pixiv.me.profile')">
            <div class="me__cover">
                <PixivRemoteThumb
                    v-if="coverUrl || coverLocalUrl"
                    :local-url="coverLocalUrl"
                    :remote-url="coverUrl"
                    usage="cover"
                    :show-ring="false"
                >
                    <template #fallback>
                        <PxIcon name="picture" :size="24" />
                    </template>
                </PixivRemoteThumb>
                <span v-else class="me__cover-empty">
                    <PxIcon name="picture" :size="24" />
                </span>
            </div>
            <div class="me__identity">
                <span class="me__profile-avatar">
                    <PixivAvatar
                        :url="avatarUrl"
                        :local-url="avatarLocalUrl"
                        :name="displayName"
                        placeholder="P"
                        fallback-class="me__profile-initial"
                        :retry-label="t('pixiv.thumb.retry')"
                    />
                </span>
                <div class="me__identity-text">
                    <div v-if="profileLoading" class="me__identity-skeleton">
                        <PxSkeleton :rows="1" />
                    </div>
                    <template v-else>
                        <span class="me__identity-name">{{ displayName }}</span>
                        <span v-if="account" class="me__identity-account">@{{ account }}</span>
                        <span v-else-if="!props.configured" class="me__identity-note">
                            {{ t('pixiv.me.notLoggedIn') }}
                        </span>
                        <span
                            v-else-if="profileError"
                            class="me__identity-note me__identity-note--error"
                        >
                            {{ profileError }}
                        </span>
                    </template>
                </div>
                <PxIconButton
                    v-if="profileError && !profileLoading"
                    class="me__profile-retry"
                    :label="t('common.retry')"
                    size="small"
                    @click="reloadProfile"
                >
                    <PxIcon name="refresh" :size="16" />
                </PxIconButton>
            </div>
            <div v-if="profileStats.length > 0" class="me__stats">
                <span v-for="item in profileStats" :key="item.key" class="me__stat">
                    <span class="me__stat-value">{{ item.value }}</span>
                    <span class="me__stat-label">{{ item.label }}</span>
                </span>
            </div>
        </section>

        <div v-if="loading" v-px-scrollbar class="me__scroll">
            <div class="me__skeleton" role="status" :aria-label="t('pixiv.me.loading')">
                <PxSkeleton v-for="index in 6" :key="index" :rows="3" />
            </div>
        </div>
        <PxStatePanel
            v-else-if="error"
            :retry-text="t('common.retry')"
            tone="error"
            :title="t('common.error')"
            :message="error"
            @retry="load"
        />

        <template v-else-if="tab === 'bookmarks'">
            <!-- 收藏标签筛选：与 Pixiv 收藏夹一致，空串代表全部。 -->
            <div v-if="bookmarkTags.length > 0" class="me__tags">
                <button
                    type="button"
                    class="me__tag"
                    :class="{ 'me__tag--on': activeTag === '' }"
                    @click="selectTag('')"
                >
                    {{ t('pixiv.me.allTags') }}
                </button>
                <button
                    v-for="tag in bookmarkTags"
                    :key="tag.name"
                    type="button"
                    class="me__tag"
                    :class="{ 'me__tag--on': activeTag === tag.name }"
                    @click="selectTag(tag.name)"
                >
                    {{ tag.name }}
                    <span class="me__tag-count">{{ tag.count }}</span>
                </button>
            </div>
            <div v-if="bookmarks.length === 0" class="me__empty">
                <PxEmpty icon="star" :description="t('pixiv.me.bookmarksEmpty')">
                    <PxButton type="primary" @click="emit('browse')">
                        {{ t('pixiv.me.browseWorks') }}
                    </PxButton>
                </PxEmpty>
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
                <PxEmpty icon="picture" :description="t('pixiv.me.historyEmpty')">
                    <PxButton type="primary" @click="emit('browse')">
                        {{ t('pixiv.me.browseWorks') }}
                    </PxButton>
                </PxEmpty>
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

.me__tags {
    display: flex;
    flex-wrap: wrap;
    gap: var(--px-space-8);
    padding: 0 var(--px-page-gutter);
}

.me__tag {
    display: inline-flex;
    align-items: center;
    gap: var(--px-space-4);
    height: 26px;
    padding: 0 var(--px-space-12);
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-full);
    background: transparent;
    color: var(--px-color-text-2);
    cursor: pointer;
    font-family: inherit;
    font-size: var(--px-font-size-12);
}

.me__tag--on {
    border-color: var(--px-color-brand);
    background: color-mix(in srgb, var(--px-color-brand) 18%, transparent);
    color: var(--px-color-text-1);
}

.me__tag-count {
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-11);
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

/* 账号头部：封面横幅 + 叠压头像 + 统计，整块固定不随列表滚动。 */
.me__profile {
    display: flex;
    flex: 0 0 auto;
    flex-direction: column;
    overflow: hidden;
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-20);
    background: var(--px-color-bg-1);
}

.me__cover {
    position: relative;
    display: flex;
    width: 100%;
    max-height: 200px;
    align-items: center;
    justify-content: center;
    overflow: hidden;
    aspect-ratio: 16 / 6;
    background: var(--px-color-bg-2);
}

.me__cover-empty {
    display: inline-flex;
    color: var(--px-color-text-4);
}

/* 头像叠压封面下沿：负上边距把头像提到横幅与身份行交界处。 */
.me__identity {
    display: flex;
    align-items: flex-end;
    gap: var(--px-space-12);
    padding: 0 var(--px-space-16) var(--px-space-12);
    margin-block-start: calc(var(--px-space-16) * -1);
}

.me__profile-avatar {
    position: relative;
    display: inline-flex;
    width: 72px;
    height: 72px;
    flex: 0 0 72px;
    align-items: center;
    justify-content: center;
    overflow: hidden;
    border: 2px solid var(--px-color-bg-1);
    border-radius: var(--px-radius-16);
    background: var(--px-color-bg-3);
}

.me__profile-initial {
    color: var(--px-color-brand);
    font-size: var(--px-font-size-22);
    font-weight: var(--px-font-weight-bold);
}

.me__identity-text {
    display: flex;
    min-width: 0;
    flex: 1 1 auto;
    flex-direction: column;
    gap: var(--px-space-2);
    padding-block-end: var(--px-space-2);
}

.me__identity-skeleton {
    width: min(200px, 100%);
}

.me__identity-name {
    overflow: hidden;
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-18);
    font-weight: var(--px-font-weight-bold);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.me__identity-account {
    overflow: hidden;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.me__identity-note {
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
}

.me__identity-note--error {
    color: var(--px-color-danger-fg);
}

.me__profile-retry {
    margin-inline-start: auto;
}

/* 统计行：数值加粗、标签弱化；窄屏折行而不是横向溢出。 */
.me__stats {
    display: flex;
    flex-wrap: wrap;
    gap: var(--px-space-8) var(--px-space-24);
    padding: var(--px-space-12) var(--px-space-16);
    border-block-start: 1px solid var(--px-color-border-subtle);
}

.me__stat {
    display: flex;
    align-items: baseline;
    gap: var(--px-space-4);
}

.me__stat-value {
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-16);
    font-variant-numeric: tabular-nums;
    font-weight: var(--px-font-weight-bold);
}

.me__stat-label {
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
}

/* 列表首屏骨架：与瀑布流同一套列宽节奏，数据到位后只换内容不换版心。 */
.me__skeleton {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(180px, 1fr));
    gap: var(--px-space-12);
}

.me__title {
    margin: 0;
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-18);
    font-weight: var(--px-font-weight-bold);
}

.me__restrict {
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
