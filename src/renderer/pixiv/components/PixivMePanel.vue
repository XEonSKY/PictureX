<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import type { PixivMe, PixivOnlineWork, PixivUserBrief } from '../../contracts'
import PxButton from '../../design-system/components/PxButton.vue'
import PxEmpty from '../../design-system/components/PxEmpty.vue'
import PxIcon from '../../design-system/components/PxIcon.vue'
import PxIconButton from '../../design-system/components/PxIconButton.vue'
import PxSegmented from '../../design-system/components/PxSegmented.vue'
import PxSkeleton from '../../design-system/components/PxSkeleton.vue'
import PxStatePanel from '../../design-system/components/PxStatePanel.vue'
import PixivAvatar from './PixivAvatar.vue'
import PixivRemoteThumb from './PixivRemoteThumb.vue'
import PixivGridView from './PixivGridView.vue'
import { cardFromOnline, type PixivCardItem } from './pixiv-card'
import {
    getPixivMe,
    listMyPixivBookmarks,
    listPixivBookmarkTags,
    listPixivFollowers,
    listPixivFollowing,
} from '../api/pixiv'
import { usePixivProfile } from '../lib/pixiv-profile'
import { isHeaderCompactScroll } from '../lib/pixiv-scroll'
import { readPixivHistory, type PixivHistoryEntry } from '../lib/pixiv-history'
import { t } from '../../util/i18n'
import type { PixivViewerQueueItem, PixivWorkOpenRequest } from '../lib/pixiv-viewer'
import { describeIpcError } from '../../util/ipc-error'
import { pixivMeListGridMetrics } from '../lib/pixiv-virtual/grid-window'
import { usePixivFixedGrid } from '../lib/pixiv-virtual/use-pixiv-fixed-grid'

/** 主页页签。 */
type MeTab = 'bookmarks' | 'following' | 'followers' | 'history'

/** 关注/粉丝单页条数：跟上游默认页长一致，偏移窗口才能按页对齐。 */
const USER_PAGE_SIZE = 30

/** 关注/粉丝已加载窗口上限：超过后丢弃头部，DOM 不随总人数增长。 */
const USER_WINDOW_MAX = USER_PAGE_SIZE * 3

/** 浏览历史一次渲染的窗口条数。 */
const HISTORY_WINDOW_SIZE = 60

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
    /** 切换账号：宿主退出当前登录后拉起新账号授权 */
    switch: []
    /** 退出登录：宿主确认后清除本地凭据 */
    logout: []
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

/**
 * 切换页签：概览区统计项直接跳到对应页签。
 *
 * @param next 目标页签
 * @returns 无
 */
function switchTab(next: MeTab): void {
    if (tab.value !== next) {
        tab.value = next
    }
}
/** 收藏下一页游标。 */
const bookmarkCursor = ref<string | null>(null)

/** 关注/粉丝用户：只保留当前窗口内的一页。 */
const users = ref<PixivUserBrief[]>([])
/** 用户下一页游标。 */
const userCursor = ref<string | null>(null)
/** 已加载用户在完整关注/粉丝列表中的起点。 */
const userStart = ref(0)

/** 浏览历史。 */
const history = ref<PixivHistoryEntry[]>([])
/** 历史窗口在完整历史中的起点。 */
const historyStart = ref(0)

/** 关注/粉丝滚动容器。 */
const usersScrollEl = ref<HTMLElement | null>(null)
/** 关注/粉丝窗口容器，用于测量网格宽度与顶部偏移。 */
const usersGridEl = ref<HTMLElement | null>(null)
/** 历史滚动容器。 */
const historyScrollEl = ref<HTMLElement | null>(null)
/** 历史窗口容器。 */
const historyGridEl = ref<HTMLElement | null>(null)

/** 列表向下滚动后折叠头部封面与资料卡，只保留操作栏与页签。 */
const compact = ref(false)

/**
 * 跟随纵向滚动切换紧凑头部；横向滚动条不触发折叠。
 *
 * @param event 捕获到的滚动事件
 * @returns 无
 */
function onMeScroll(event: Event): void {
    const next = isHeaderCompactScroll(event)
    if (compact.value !== next) {
        compact.value = next
    }
}

/** 加载中。 */
const loading = ref(false)
/** 追加加载中。 */
const loadingMore = ref(false)
/** 按 offset 换页中。 */
const seeking = ref(false)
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

/** 收藏卡片。 */
const cards = computed<PixivCardItem[]>(() => bookmarks.value.map(cardFromOnline))

/**
 * 关注/粉丝完整总数。
 *
 * 优先用账号资料里的计数；资料缺失时只按已加载条数兜底，不伪造更大的总量，
 * 此时滚动条长度等于已加载窗口，续页仍可走「加载更多」。
 */
const userTotal = computed<number>(() => {
    const known =
        tab.value === 'following'
            ? (me.value?.followingCount ?? null)
            : (me.value?.followerCount ?? null)
    const loaded = userStart.value + users.value.length
    return known === null ? loaded : Math.max(known, loaded)
})

/** 当前渲染的历史窗口：历史全部在内存里，按窗口切片控制 DOM 数量。 */
const historyWindow = computed<PixivHistoryEntry[]>(() =>
    history.value.slice(historyStart.value, historyStart.value + HISTORY_WINDOW_SIZE),
)

/** 关注/粉丝列表的滚动窗口；行式列表固定单列，窗口起点由 offset 决定。 */
const {
    range: usersRange,
    gridStyle: usersGridStyle,
    windowStyle: usersWindowStyle,
    onScroll: onUsersScroll,
    measure: measureUsers,
} = usePixivFixedGrid({
    scrollElement: usersScrollEl,
    gridElement: usersGridEl,
    count: () => users.value.length,
    total: () => userTotal.value,
    startIndex: () => userStart.value,
    metrics: pixivMeListGridMetrics,
    fixedColumns: () => 1,
    onWindowRequest: requestUserWindow,
})

/** 历史列表的滚动窗口：数据已在内存，窗口请求只移动起点。 */
const {
    gridStyle: historyGridStyle,
    windowStyle: historyWindowStyle,
    onScroll: onHistoryScroll,
    measure: measureHistory,
} = usePixivFixedGrid({
    scrollElement: historyScrollEl,
    gridElement: historyGridEl,
    count: () => historyWindow.value.length,
    total: () => history.value.length,
    startIndex: () => historyStart.value,
    metrics: pixivMeListGridMetrics,
    fixedColumns: () => 1,
    onWindowRequest: requestHistoryWindow,
})

/**
 * 写入关注/粉丝滚动容器。
 *
 * @param element 模板 ref 传入的节点
 * @returns 无
 */
function setUsersScroll(element: unknown): void {
    usersScrollEl.value = (element as HTMLElement | null) ?? null
}

/**
 * 写入历史滚动容器。
 *
 * @param element 模板 ref 传入的节点
 * @returns 无
 */
function setHistoryScroll(element: unknown): void {
    historyScrollEl.value = (element as HTMLElement | null) ?? null
}

/**
 * 把两个列表的滚动容器拉回顶部。
 *
 * @returns 无
 */
function resetScrollTop(): void {
    const elements = [usersScrollEl.value, historyScrollEl.value]
    for (const element of elements) {
        if (element) {
            element.scrollTop = 0
        }
    }
}

/**
 * 页签或筛选切换后回到列表顶部，并让窗口按新数据重新测量。
 *
 * 先就地清掉旧容器的滚动位置与窗口缓存，避免新数据进 DOM 时按旧偏移误触发换页；
 * 新容器挂载后再测量一次，让行高与列数随新页签生效。
 *
 * @returns 无
 */
function resetWindows(): void {
    userStart.value = 0
    historyStart.value = 0
    resetScrollTop()
    measureUsers()
    measureHistory()
    void nextTick(() => {
        resetScrollTop()
        measureUsers()
        measureHistory()
    })
}

/**
 * 滚动进入未加载区时按 offset 换页。
 *
 * 关注/粉丝的上游游标就是偏移量，因此中段跳转与相邻续页走同一套 offset 拉取，
 * 已加载窗口始终只有一页，DOM 数量不随总人数增长。
 *
 * @param targetIndex 可见区建议的窗口起点
 * @returns 无
 */
async function requestUserWindow(targetIndex: number): Promise<void> {
    if (tab.value !== 'following' && tab.value !== 'followers') {
        return
    }
    if (loading.value || loadingMore.value || seeking.value) {
        return
    }
    const offset = Math.max(0, Math.floor(targetIndex / USER_PAGE_SIZE) * USER_PAGE_SIZE)
    if (offset === userStart.value) {
        return
    }
    seeking.value = true
    error.value = null
    try {
        const page =
            tab.value === 'following'
                ? await listPixivFollowing({ cursor: String(offset), limit: USER_PAGE_SIZE })
                : await listPixivFollowers({ cursor: String(offset), limit: USER_PAGE_SIZE })
        if (page.items.length === 0) {
            userStart.value = 0
            await load()
            return
        }
        users.value = page.items
        userStart.value = offset
        userCursor.value = page.nextCursor
    } catch (caught) {
        error.value = describeIpcError(caught, t('common.error'))
    } finally {
        seeking.value = false
    }
}

/**
 * 历史滚动进入未加载区时移动窗口起点。
 *
 * @param targetIndex 可见区建议的窗口起点
 * @returns 无
 */
function requestHistoryWindow(targetIndex: number): void {
    if (tab.value !== 'history') {
        return
    }
    const maxStart = Math.max(0, history.value.length - HISTORY_WINDOW_SIZE)
    const offset = Math.min(
        maxStart,
        Math.max(0, Math.floor(targetIndex / HISTORY_WINDOW_SIZE) * HISTORY_WINDOW_SIZE),
    )
    if (offset === historyStart.value) {
        return
    }
    historyStart.value = offset
}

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
    resetWindows()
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
            // 首屏页与 offset 换页用同一页长，窗口起点才能按页对齐。
            const page =
                tab.value === 'following'
                    ? await listPixivFollowing({ limit: USER_PAGE_SIZE })
                    : await listPixivFollowers({ limit: USER_PAGE_SIZE })
            users.value = page.items
            userCursor.value = page.nextCursor
        } else {
            history.value = readPixivHistory()
        }
    } catch (caught) {
        error.value = describeIpcError(caught, t('common.error'))
    } finally {
        loading.value = false
        // 数据到位后再拉一次滚动位置，新页签的容器此时才真正存在。
        void nextTick(() => {
            resetScrollTop()
            measureUsers()
            measureHistory()
        })
    }
}

/**
 * 追加当前页签下一页。
 *
 * 关注/粉丝超过窗口上限时丢弃头部并前移起点，滚动位置由上下占位保持，
 * 因此「加载更多」不会让 DOM 随加载次数无限增长。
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
                    ? await listPixivFollowing({ cursor: userCursor.value, limit: USER_PAGE_SIZE })
                    : await listPixivFollowers({ cursor: userCursor.value, limit: USER_PAGE_SIZE })
            users.value = [...users.value, ...page.items]
            userCursor.value = page.nextCursor
            trimUserWindow()
        }
    } catch (caught) {
        error.value = describeIpcError(caught, t('common.error'))
    } finally {
        loadingMore.value = false
    }
}

/**
 * 已加载用户超过窗口上限时丢弃头部。
 *
 * 只丢弃可见区之上的行：起点与占位同步前移，用户当前看到的内容不会跳动。
 *
 * @returns 无
 */
function trimUserWindow(): void {
    const excess = users.value.length - USER_WINDOW_MAX
    if (excess <= 0) {
        return
    }
    const visibleOffset = usersRange.value.visibleStartIndex - userStart.value
    if (visibleOffset < excess) {
        return
    }
    users.value = users.value.slice(excess)
    userStart.value += excess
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
    compact.value = false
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
    <section class="me" :class="{ 'me--compact': compact }" @scroll.capture.passive="onMeScroll">
        <div class="me__head">
            <div class="me__banner">
                <div class="me__banner-blur" aria-hidden="true">
                    <PixivRemoteThumb
                        v-if="avatarUrl || avatarLocalUrl"
                        :local-url="avatarLocalUrl"
                        :remote-url="avatarUrl"
                        usage="avatar"
                        :show-ring="false"
                        eager
                    >
                        <template #fallback>
                            <span class="me__banner-blank" />
                        </template>
                    </PixivRemoteThumb>
                    <span v-else class="me__banner-blank" />
                </div>
                <div v-if="coverUrl || coverLocalUrl" class="me__banner-cover">
                    <PixivRemoteThumb
                        :local-url="coverLocalUrl"
                        :remote-url="coverUrl"
                        usage="cover"
                        :show-ring="false"
                        eager
                    >
                        <template #fallback>
                            <span class="me__banner-blank" />
                        </template>
                    </PixivRemoteThumb>
                </div>
                <div class="me__banner-fade" aria-hidden="true" />
                <div class="me__banner-bar">
                    <button
                        type="button"
                        class="me__tool"
                        :aria-label="t('common.back')"
                        :title="t('common.back')"
                        @click="emit('back')"
                    >
                        <PxIcon name="back" :size="16" />
                    </button>
                    <span class="me__banner-spacer" />
                    <template v-if="props.configured">
                        <button
                            type="button"
                            class="me__tool me__tool--text"
                            @click="emit('switch')"
                        >
                            {{ t('pixiv.account.switch') }}
                        </button>
                        <button
                            type="button"
                            class="me__tool me__tool--text me__tool--danger"
                            @click="emit('logout')"
                        >
                            {{ t('pixiv.logout') }}
                        </button>
                    </template>
                </div>
            </div>

            <section class="me__card" :aria-label="t('pixiv.me.profile')">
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
                            <span v-if="account" class="me__identity-account">
                                @{{ account }}
                            </span>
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
                <p v-if="me?.comment" class="me__bio" :title="me.comment">
                    {{ me.comment }}
                </p>
                <div class="me__stats">
                    <button type="button" class="me__stat" @click="switchTab('following')">
                        <span class="me__stat-value px-num">{{ me?.followingCount ?? 0 }}</span>
                        <span class="me__stat-label">{{ t('pixiv.account.followingLabel') }}</span>
                    </button>
                    <span class="me__stat-sep" aria-hidden="true" />
                    <button type="button" class="me__stat" @click="switchTab('followers')">
                        <span class="me__stat-value px-num">{{ me?.followerCount ?? 0 }}</span>
                        <span class="me__stat-label">{{ t('pixiv.account.followerLabel') }}</span>
                    </button>
                    <span class="me__stat-sep" aria-hidden="true" />
                    <span class="me__stat me__stat--static">
                        <span class="me__stat-value px-num">{{ me?.totalWorks ?? 0 }}</span>
                        <span class="me__stat-label">{{ t('pixiv.account.worksLabel') }}</span>
                    </span>
                </div>
            </section>
        </div>

        <div class="me__tabs-bar">
            <div class="me__tabs" role="tablist" :aria-label="t('pixiv.me.title')">
                <button
                    v-for="item in tabItems"
                    :key="item.value"
                    type="button"
                    role="tab"
                    class="me__tab"
                    :class="{ 'me__tab--on': tab === item.value }"
                    :aria-selected="tab === item.value"
                    @click="tab = item.value as MeTab"
                >
                    {{ item.label }}
                </button>
            </div>
            <PxSegmented
                v-if="tab === 'bookmarks'"
                class="me__restrict"
                size="sm"
                :model-value="restrict"
                :items="restrictItems"
                :label="t('pixiv.me.restrict')"
                @update:model-value="changeRestrict($event as 'public' | 'private')"
            />
        </div>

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
            <PixivGridView
                v-else
                class="me__bookmarks"
                :items="cards"
                layout="masonry"
                :loading="false"
                :error="null"
                :loading-more="loadingMore"
                :has-more="bookmarkCursor !== null"
                :busy="loadingMore"
                :total="bookmarks.length"
                :start-index="0"
                :can-download="false"
                :can-bookmark="false"
                :progress-label="t('pixiv.loading')"
                :empty-description="t('pixiv.me.bookmarksEmpty')"
                :loading-text="t('common.loading')"
                :error-title="t('common.error')"
                :retry-text="t('common.retry')"
                :loading-more-text="t('common.loadMore')"
                :end-text="t('pixiv.list.end')"
                @open="openBookmark"
                @load-more="loadMore"
            />
        </template>

        <template v-else-if="tab === 'following' || tab === 'followers'">
            <div v-if="users.length === 0" class="me__empty">
                <PxEmpty icon="picture" :description="t('pixiv.me.usersEmpty')" />
            </div>
            <div
                v-else
                v-px-scrollbar
                :ref="setUsersScroll"
                class="me__scroll"
                @scroll.passive="onUsersScroll"
            >
                <div ref="usersGridEl" class="me__window" :style="usersWindowStyle">
                    <ul class="me__users" :style="usersGridStyle">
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
                </div>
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
            <div
                v-else
                v-px-scrollbar
                :ref="setHistoryScroll"
                class="me__scroll"
                @scroll.passive="onHistoryScroll"
            >
                <div ref="historyGridEl" class="me__window" :style="historyWindowStyle">
                    <ul class="me__users" :style="historyGridStyle">
                        <li v-for="entry in historyWindow" :key="entry.illustId">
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
    line-height: 18px;
}

.me__tag--on {
    border-color: var(--px-color-brand);
    background: color-mix(in srgb, var(--px-color-brand) 18%, transparent);
    color: var(--px-color-text-1);
}

.me__tag-count {
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-11);
    line-height: 16px;
}

/* 个人主页头部：模糊头像/封面横幅 + 上移压边的资料卡，参考账户页式布局。 */
.me__head {
    display: flex;
    flex: 0 0 auto;
    flex-direction: column;
    margin-inline: var(--px-page-gutter);
}

.me__banner {
    position: relative;
    height: 176px;
    overflow: hidden;
    border-radius: var(--px-radius-20);
    background: var(--px-color-bg-3);
    color: var(--px-color-text-3);
    transition: height var(--px-motion-base) var(--px-ease-standard);
}

/* 滚动后只保留一条工具栏高度的横幅。 */
.me--compact .me__banner {
    height: 56px;
}

/* 未配置封面时用头像放大模糊铺底；封面存在时清晰封面盖在模糊层之上。 */
.me__banner-blur {
    position: absolute;
    transform: scale(1.25);
    filter: blur(var(--px-media-blur-thick)) saturate(1.3);
    inset: 0;
}

.me__banner-cover {
    position: absolute;
    inset: 0;
}

.me__banner-blank {
    display: block;
    width: 100%;
    height: 100%;
    background: linear-gradient(
        120deg,
        color-mix(in srgb, var(--px-color-brand) 18%, var(--px-color-bg-3)) 0%,
        var(--px-color-bg-3) 50%,
        color-mix(in srgb, var(--px-color-pixiv-brand) 18%, var(--px-color-bg-3)) 100%
    );
}

.me__banner-fade {
    position: absolute;
    background: linear-gradient(
        180deg,
        transparent 35%,
        color-mix(in srgb, var(--px-color-media-stage) 28%, transparent)
    );
    pointer-events: none;
    inset: 0;
}

.me__banner-bar {
    position: absolute;
    z-index: 2;
    display: flex;
    align-items: center;
    gap: var(--px-space-8);
    inset-block-start: 16px;
    inset-inline: 16px;
    transition: inset-block-start var(--px-motion-base) var(--px-ease-standard);
}

.me--compact .me__banner-bar {
    inset-block-start: 12px;
}

.me__banner-spacer {
    flex: 1;
}

/* 封面上的玻璃胶囊按钮：图标或文字都落在同一条 32px 高的底上。 */
.me__tool {
    display: inline-flex;
    height: 32px;
    min-width: 32px;
    align-items: center;
    justify-content: center;
    padding: 0 var(--px-space-8);
    border: 1px solid color-mix(in srgb, var(--px-color-media-ink-1) 22%, transparent);
    border-radius: 20px;
    background: color-mix(in srgb, var(--px-color-media-stage) 35%, transparent);
    color: var(--px-color-media-ink-1);
    cursor: pointer;
    font-family: inherit;
    font-size: var(--px-font-size-12);
    line-height: 18px;
    backdrop-filter: blur(var(--px-media-blur-base)) saturate(180%);
    box-shadow:
        inset 0 1px 0 color-mix(in srgb, var(--px-color-media-ink-1) 35%, transparent),
        var(--px-color-media-shadow-1);
    transition: background var(--px-motion-fast) var(--px-ease-standard);
}

.me__tool:hover {
    background: color-mix(in srgb, var(--px-color-media-stage) 55%, transparent);
}

.me__tool--text {
    padding-inline: var(--px-space-12);
}

.me__tool--danger {
    color: color-mix(in srgb, var(--px-color-danger-fg) 45%, var(--px-color-media-ink-1));
}

.me__card {
    position: relative;
    z-index: 1;
    display: flex;
    max-height: 1200px;
    flex-direction: column;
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

.me--compact .me__card {
    max-height: 0;
    margin-block-start: 0;
    padding-block: 0;
    border-color: transparent;
    opacity: 0;
    pointer-events: none;
}

.me__identity {
    display: flex;
    min-width: 0;
    align-items: flex-start;
    gap: var(--px-space-12);
}

.me__profile-avatar {
    position: relative;
    display: inline-flex;
    width: 84px;
    height: 84px;
    flex: 0 0 84px;
    align-items: center;
    justify-content: center;
    overflow: hidden;
    border: 3px solid var(--px-color-bg-1);
    border-radius: 22px;
    background: var(--px-color-bg-3);
}

.me__profile-initial {
    color: var(--px-color-brand);
    font-size: var(--px-font-size-22);
    line-height: 30px;
    font-weight: var(--px-font-weight-bold);
}

.me__identity-text {
    display: flex;
    min-width: 0;
    flex: 1 1 auto;
    flex-direction: column;
    gap: var(--px-space-2);
    padding-block-start: var(--px-space-4);
}

.me__identity-skeleton {
    width: min(200px, 100%);
}

.me__identity-name {
    overflow: hidden;
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-18);
    line-height: 26px;
    font-weight: var(--px-font-weight-bold);
    letter-spacing: var(--px-tracking-tight);
    text-overflow: ellipsis;
    white-space: nowrap;
}

.me__identity-account {
    overflow: hidden;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: 18px;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.me__identity-note {
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

.me__identity-note--error {
    color: var(--px-color-danger-fg);
}

.me__profile-retry {
    margin-inline-start: auto;
}

.me__bio {
    display: -webkit-box;
    max-height: calc(20px * 4);
    margin: 10px 0 0;
    overflow: hidden;
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
    line-height: 20px;
    white-space: pre-wrap;
    word-break: break-word;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 4;
}

/* 统计行：数字在前、标签在后，项间用细竖线分隔；关注/粉丝可点击切页签。 */
.me__stats {
    display: flex;
    align-items: baseline;
    gap: 14px;
    margin-block-start: 10px;
}

.me__stat {
    display: inline-flex;
    align-items: baseline;
    gap: 4px;
    padding: 0;
    border: 0;
    background: none;
    color: inherit;
    cursor: pointer;
    font: inherit;
    user-select: none;
}

.me__stat--static {
    cursor: default;
}

.me__stat-value {
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-16);
    font-variant-numeric: tabular-nums;
    font-weight: var(--px-font-weight-bold);
    line-height: 22px;
}

.me__stat-label {
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: 18px;
}

.me__stat-sep {
    width: 1px;
    height: 12px;
    align-self: center;
    background: color-mix(in srgb, var(--px-color-text-3) 20%, transparent);
}

/* 页签栏：纯文字横排 + 选中下划线，右侧保留收藏可见性切换。 */
.me__tabs-bar {
    display: flex;
    min-height: 36px;
    flex: 0 0 auto;
    align-items: center;
    gap: var(--px-space-16);
    margin-inline: var(--px-page-gutter);
}

.me__tabs {
    display: flex;
    min-width: 0;
    align-items: center;
    gap: 20px;
}

.me__tab {
    position: relative;
    height: 36px;
    padding: 0;
    border: 0;
    background: none;
    color: var(--px-color-text-3);
    cursor: pointer;
    font-family: inherit;
    font-size: var(--px-font-size-14);
    line-height: 20px;
    white-space: nowrap;
    transition: color var(--px-motion-fast) var(--px-ease-standard);
}

.me__tab:hover {
    color: var(--px-color-text-1);
}

.me__tab--on {
    color: var(--px-color-text-1);
    font-weight: var(--px-font-weight-bold);
}

.me__tab--on::after {
    position: absolute;
    bottom: 4px;
    left: 50%;
    width: 20px;
    height: 3px;
    border-radius: 2px;
    background: var(--px-color-brand);
    content: '';
    transform: translateX(-50%);
}

.me__restrict {
    margin-inline-start: auto;
}

/* 列表首屏骨架：与瀑布流同一套列宽节奏，数据到位后只换内容不换版心。 */
.me__skeleton {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(180px, 1fr));
    gap: var(--px-space-12);
}

.me__scroll {
    display: flex;
    flex: 1;
    min-height: 0;
    flex-direction: column;
    gap: var(--px-space-12);
    overflow-y: auto;
    padding-inline: var(--px-page-gutter);
}

.me__empty {
    display: flex;
    flex: 1;
    align-items: center;
    justify-content: center;
}

/* 收藏作品区复用共享列表的滚动容器，这里只负责占满剩余高度。 */
.me__bookmarks {
    flex: 1;
    min-height: 0;
}

.me__more {
    display: flex;
    justify-content: center;
    padding-block: var(--px-space-8);
}

/* 行式列表：列数与行高由虚拟窗口的内联样式下发，CSS 只负责列表复位。 */
.me__users {
    display: grid;
    min-width: 0;
    margin: 0;
    padding: 0;
    list-style: none;
}

/* 虚拟窗口占位容器：上下内边距由窗口样式写入，未加载的行不进 DOM。 */
.me__window {
    display: block;
    min-width: 0;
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
    line-height: 20px;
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
    line-height: 20px;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.me__user-account {
    overflow: hidden;
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-12);
    line-height: 18px;
    text-overflow: ellipsis;
    white-space: nowrap;
}
</style>
