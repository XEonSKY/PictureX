<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import {
    PxButton,
    PxDialog,
    PxIcon,
    PxIconButton,
    PxInput,
    PxPageHeader,
    PxStatePanel,
} from '@xeonsky/app-ui'
import PixivAccountCard from '../components/pixiv/PixivAccountCard.vue'
import PixivAuthorPage from '../components/pixiv/PixivAuthorPage.vue'
import PixivDownloadDialog from '../components/pixiv/PixivDownloadDialog.vue'
import PixivAuthorsPage from '../components/pixiv/PixivAuthorsPage.vue'
import PixivFeedPanel from '../components/pixiv/PixivFeedPanel.vue'
import PixivHomeDashboard from '../components/pixiv/PixivHomeDashboard.vue'
import PixivMePanel from '../components/pixiv/PixivMePanel.vue'
import PixivSearchPanel from '../components/pixiv/PixivSearchPanel.vue'
import PixivSeriesPage from '../components/pixiv/PixivSeriesPage.vue'
import PixivSourceSwitch from '../components/pixiv/PixivSourceSwitch.vue'
import PixivTagPage from '../components/pixiv/PixivTagPage.vue'
import PixivTagsPage from '../components/pixiv/PixivTagsPage.vue'
import PixivWorkViewer from '../components/pixiv/PixivWorkViewer.vue'
import PixivWorksPanel from '../components/pixiv/PixivWorksPanel.vue'
import { loginPixivCode, logoutPixiv } from '../api/pixiv'
import type { PixivFeedKind, PixivOnlineWork, PixivWorkSummary } from '@picturex/contracts'
import { queueItemFromOnline, queueItemFromWork } from '../lib/pixiv-viewer'
import { t } from '@picturex/renderer/lib/i18n'
import { describeIpcError } from '@picturex/renderer/lib/ipc-error'
import { usePixivData } from '../lib/pixiv-view/use-pixiv-data'
import { usePixivDownload } from '../lib/pixiv-view/use-pixiv-download'
import { usePixivNavigation } from '../lib/pixiv-view/use-pixiv-navigation'
import { usePixivOnlineFallback } from '../lib/pixiv-view/use-pixiv-online-fallback'
import { usePixivSearch } from '../lib/pixiv-view/use-pixiv-search'
import { usePixivSource } from '../lib/pixiv-view/use-pixiv-source'
import { usePixivSync } from '../lib/pixiv-view/use-pixiv-sync'
import { usePixivViewer } from '../lib/pixiv-view/use-pixiv-viewer'
import { isPixivLocalMode, setPixivOfflineMode } from '../lib/pixiv-offline'

/**
 * Pixiv 页面。
 *
 * 四层结构：作品库（本地或在线）、作者页、标签页、搜索视图，外加全屏作品查看器。
 * 数据来源只有顶栏的「本地 / 在线」一个开关，所有子视图都跟随它；
 * 各类列表的卡片样式与布局完全一致。
 *
 * 本文件只负责编排组合式与模板：状态加载、来源回落、同步、下载、筛选侧栏、
 * 模式栈与查看器队列分别收在 lib/pixiv-view 下。
 */
const props = defineProps<{
    /** 引擎是否就绪 */
    ready: boolean
}>()

/** 页面级提示文案，用于一次性的反馈。 */
const notice = ref('')
/** 浏览器授权进行中：按钮转圈并禁用重复点击。 */
const authorizing = ref(false)
/** 授权失败原因；与同步错误分开展示，避免覆盖同步进度。 */
const authError = ref('')
/** 退出登录进行中。 */
const loggingOut = ref(false)
/** 待确认的账号操作：切换或退出；null 表示无。 */
const accountAction = ref<'switch' | 'logout' | null>(null)
/** 首页「发现」入口指定的推荐流页签。 */
const feedKind = ref<PixivFeedKind>('recommend')
/** 首页「发现」入口点击序号：重复点同一入口也要切回对应页签。 */
const feedNonce = ref(0)

const { worksTotal, worksRevision, onlineRevision, profileRevision, bumpData, bumpWorks } =
    usePixivData()
const { status, error, loaded, configured, accountRevision, source, offlineFallback, loadStatus } =
    usePixivSource({ ready: () => props.ready })

// 本地模式与在线内容彻底隔离：来源为本地或未登录都算本地模式，判定只在这里做一次。
watch(
    [source, configured],
    ([nextSource, nextConfigured]) => {
        setPixivOfflineMode(isPixivLocalMode(nextSource, nextConfigured))
    },
    { immediate: true },
)
const { onPanelError, onPanelRecovered } = usePixivOnlineFallback({ source, notice })
const { syncing, syncDone, syncTotal, syncNote, syncError, syncText, syncLibrary } = usePixivSync({
    reloadStatus: loadStatus,
    bumpData,
    bumpWorks,
})
const { downloadOpen, downloadIds, downloadNote, requestDownload, onDownloadDone } =
    usePixivDownload({ bumpData })

// 搜索与导航互相引用：都只在事件回调里取值，setup 阶段不会互相调用。
const search = usePixivSearch({
    enter: () => navigationState.navigateTo('search'),
    exit: () => navigationState.goBack(),
})
const navigationState = usePixivNavigation({
    source,
    searchWord: search.searchWord,
    configured,
    worksTotal,
    closeViewer: () => viewerState.closeViewer(),
})
const {
    mode,
    section,
    openSection,
    resetToHome,
    authorTarget,
    tagTarget,
    seriesTarget,
    meTab,
    subtitle,
    saveScroll,
    setMainRef,
    goBack,
    navigateTo,
    openMe,
    openAuthor,
    openTag,
    openSeries,
    gotoSettings,
} = navigationState
const {
    searchInput,
    setSearchField,
    searchWord,
    searchRevision,
    submitSearch,
    exitSearch,
    open: suggestOpen,
    words: suggestWords,
    history: searchHistory,
    trending: trendingTags,
    onFocus: onSearchFocus,
    onBlur: onSearchBlur,
    pick: pickSuggestion,
} = search

/** 页头副标题：子视图显示对象名，作品库显示同步状态，首页保持简洁。 */
const headerSubtitle = computed<string>(() => {
    if (mode.value !== 'library') {
        return subtitle.value
    }
    if (syncing.value) {
        return syncTotal.value > 0
            ? `${syncText.value} · ${t('pixiv.syncCount', { done: syncDone.value, total: syncTotal.value })}`
            : syncText.value
    }
    return syncNote.value
})

/**
 * 打开系统浏览器完成 Pixiv OAuth 授权，成功后重读登录状态并刷新页面数据。
 *
 * 与设置页共用同一套 IPC：主进程负责 PKCE、协议回调与内嵌窗口兜底。
 *
 * @returns 无
 */
async function authorizePixiv(): Promise<void> {
    if (authorizing.value) {
        return
    }
    authorizing.value = true
    authError.value = ''
    try {
        const result = await window.picturex.app.authorizePixiv()
        if (!result) {
            notice.value = t('pixiv.authorizeCanceled')
            return
        }
        await loginPixivCode(result.code, result.verifier)
        await loadStatus()
        bumpData()
        notice.value = t('pixiv.loggedIn')
    } catch (caught) {
        authError.value = describeIpcError(caught, t('pixiv.loginFailed'))
    } finally {
        authorizing.value = false
    }
}

/**
 * 取消等待中的浏览器授权。
 *
 * @returns 无
 */
async function cancelAuthorize(): Promise<void> {
    await window.picturex.app.cancelPixivAuthorize()
}

/**
 * 退出当前 Pixiv 登录：清除本地凭据、回到数据首页并重读状态。
 *
 * @returns 无
 */
async function logoutAccount(): Promise<void> {
    if (loggingOut.value) {
        return
    }
    loggingOut.value = true
    try {
        await logoutPixiv()
        await loadStatus()
        bumpData()
        resetToHome()
    } catch (caught) {
        notice.value = describeIpcError(caught, t('common.error'))
    } finally {
        loggingOut.value = false
    }
}

/**
 * 确认并执行待处理的账号操作。
 *
 * 切换账号先退出当前登录，再拉起浏览器授权新账号；退出仅清除凭据。
 *
 * @returns 无
 */
async function confirmAccountAction(): Promise<void> {
    const action = accountAction.value
    accountAction.value = null
    if (action === 'logout') {
        await logoutAccount()
        return
    }
    if (action === 'switch') {
        await logoutAccount()
        await authorizePixiv()
    }
}

const viewerState = usePixivViewer({ openTag, openSeries })
const {
    viewerIllustId,
    viewerSeed,
    viewerQueue,
    viewerQueueIndex,
    viewerHasMore,
    onSelectWork,
    onSelectIllust,
    closeViewer,
    onViewerRequestMore,
    openTagFromViewer,
    openSeriesFromViewer,
} = viewerState

/**
 * 从首页「最近作品」预览打开查看器：预览项即整个队列。
 *
 * @param work 首页取到的作品摘要
 * @returns 无
 */
function openRecentWork(work: PixivWorkSummary): void {
    onSelectWork({
        illustId: work.illustId,
        queue: [queueItemFromWork(work)],
        index: 0,
        hasMore: false,
        loadMore: null,
    })
}

/**
 * 查看器里点相关作品：把该作品作为新队列的第一项重新打开。
 *
 * 相关作品之间没有列表上下文，队列只有这一件；用户可以在查看器里继续看相关作品，
 * 由此形成一条探索路径。
 *
 * @param work 被点击的在线作品
 * @returns 无
 */
function openRelatedWork(work: PixivOnlineWork): void {
    onSelectIllust({
        illustId: work.illustId,
        queue: [queueItemFromOnline(work)],
        index: 0,
        hasMore: false,
        loadMore: null,
    })
}

/**
 * 从首页「发现」入口进入在线推荐流。
 *
 * 榜单 / 推荐 / 最新共用作品库的在线象限：先切到在线来源，再按页签打开，
 * 未登录时由推荐流自身给出登录引导，不会发出必然失败的请求。
 *
 * @param kind 推荐流页签
 * @returns 无
 */
function openFeed(kind: PixivFeedKind): void {
    source.value = 'online'
    feedKind.value = kind
    feedNonce.value += 1
    openSection('works')
}
</script>

<template>
    <section class="pixiv">
        <PxPageHeader variant="fixed" :title="t('pixiv.title')" :subtitle="headerSubtitle">
            <!-- 返回/前进入口放在标题左侧，与首页、相册页头一致；顶部分区 Tab 已移除。 -->
            <template #leading>
                <PxIconButton
                    v-if="mode === 'library' && section !== 'home'"
                    :label="t('pixiv.home.back')"
                    @click="openSection('home')"
                >
                    <PxIcon name="home" :size="16" />
                </PxIconButton>
                <PxIconButton
                    v-if="mode === 'search'"
                    :label="t('pixiv.search.exit')"
                    @click="exitSearch"
                >
                    <PxIcon name="back" :size="16" />
                </PxIconButton>
            </template>
            <template #actions>
                <div class="pixiv__search">
                    <div
                        class="pixiv__search-box"
                        @focusin="onSearchFocus"
                        @focusout="onSearchBlur"
                    >
                        <PxInput
                            :ref="setSearchField"
                            v-model="searchInput"
                            :placeholder="t('pixiv.searchPlaceholder')"
                            @keydown.enter="submitSearch"
                        />
                        <PxIconButton :label="t('pixiv.search.submit')" @click="submitSearch">
                            <PxIcon name="search" :size="16" />
                        </PxIconButton>
                        <!-- 联想面板：输入中给上游候选词，空输入给本地历史与热门标签。 -->
                        <div v-if="suggestOpen" class="pixiv__suggest" role="listbox">
                            <template v-if="suggestWords.length > 0">
                                <button
                                    v-for="word in suggestWords"
                                    :key="word"
                                    type="button"
                                    class="pixiv__suggest-item"
                                    @mousedown.prevent="pickSuggestion(word)"
                                >
                                    {{ word }}
                                </button>
                            </template>
                            <template v-else>
                                <template v-if="searchHistory.length > 0">
                                    <p class="pixiv__suggest-title">
                                        {{ t('pixiv.search.history') }}
                                    </p>
                                    <button
                                        v-for="word in searchHistory"
                                        :key="word"
                                        type="button"
                                        class="pixiv__suggest-item"
                                        @mousedown.prevent="pickSuggestion(word)"
                                    >
                                        {{ word }}
                                    </button>
                                </template>
                                <template v-if="trendingTags.length > 0">
                                    <p class="pixiv__suggest-title">
                                        {{ t('pixiv.search.trending') }}
                                    </p>
                                    <button
                                        v-for="item in trendingTags"
                                        :key="item.tag"
                                        type="button"
                                        class="pixiv__suggest-item"
                                        @mousedown.prevent="pickSuggestion(item.tag)"
                                    >
                                        {{ item.translatedName || item.tag }}
                                    </button>
                                </template>
                                <p
                                    v-if="searchHistory.length === 0 && trendingTags.length === 0"
                                    class="pixiv__suggest-title"
                                >
                                    {{ t('pixiv.search.suggestEmpty') }}
                                </p>
                            </template>
                        </div>
                    </div>
                </div>
                <!-- 唯一的数据来源开关：作品库、作者页、标签页与搜索视图全部跟随它。 -->
                <span v-if="offlineFallback" class="pixiv__offline-pill" role="status">
                    {{ t('pixiv.offlinePill') }}
                </span>
                <PxButton v-if="offlineFallback" size="small" type="text" @click="source = 'local'">
                    {{ t('pixiv.useLocal') }}
                </PxButton>
                <!-- 来源开关与账号头像同处页头：切换来源不需要滚到工具栏。 -->
                <PixivSourceSwitch v-model="source" />
                <!-- 账号信息卡固定在右上角：头像即入口，未登录时是登录按钮。 -->
                <PixivAccountCard
                    :configured="configured"
                    :fallback-name="status?.userName ?? null"
                    :revision="accountRevision"
                    :authorizing="authorizing"
                    @me="openMe"
                    @signin="authorizePixiv"
                    @cancel="cancelAuthorize"
                    @switch="accountAction = 'switch'"
                    @logout="accountAction = 'logout'"
                />
            </template>
        </PxPageHeader>

        <p v-if="authError" class="pixiv__alert" role="alert">{{ authError }}</p>
        <p v-if="syncError" class="pixiv__alert" role="alert">{{ syncError }}</p>
        <p v-if="downloadNote" class="pixiv__alert pixiv__alert--ok" role="status">
            {{ downloadNote }}
        </p>
        <p v-if="notice" class="pixiv__alert" role="status">
            {{ notice }}
            <PxIconButton :label="t('common.close')" size="small" @click="notice = ''">
                <PxIcon name="close" :size="12" />
            </PxIconButton>
        </p>

        <PxStatePanel
            v-if="error && !loaded"
            :retry-text="t('common.retry')"
            tone="error"
            :title="t('common.error')"
            :message="error"
            @retry="loadStatus"
        />

        <div v-else class="pixiv__body">
            <div :ref="setMainRef" class="pixiv__main" @scroll.capture.passive="saveScroll">
                <!-- 未登录只提示、不遮挡本地数据；在线象限有自己的登录引导。 -->
                <div
                    v-if="loaded && !configured && mode === 'library' && source === 'local'"
                    class="pixiv__login"
                >
                    <div class="pixiv__login-text">
                        <span class="pixiv__login-title">{{ t('pixiv.needLogin') }}</span>
                    </div>
                    <div class="pixiv__login-actions">
                        <PxButton type="primary" :loading="authorizing" @click="authorizePixiv">
                            {{ t('pixiv.authorize') }}
                        </PxButton>
                        <PxButton v-if="authorizing" @click="cancelAuthorize">
                            {{ t('pixiv.authorizeCancel') }}
                        </PxButton>
                    </div>
                </div>

                <!-- 数据首页：作品/作者/标签总量、缓存占用与同步状态。 -->
                <PixivHomeDashboard
                    v-if="mode === 'library' && section === 'home'"
                    :ready="props.ready"
                    :revision="worksRevision"
                    @navigate="openSection"
                    @feed="openFeed"
                    @me="openMe"
                    @sync="syncLibrary"
                    @search="navigateTo('search')"
                    @settings="gotoSettings"
                    @open-work="openRecentWork"
                    @open-author="openAuthor"
                />

                <!-- 作品库：本地列表与在线推荐流共用同一个一级分区。 -->
                <div v-else-if="mode === 'library' && section === 'works'" class="pixiv__view">
                    <PixivWorksPanel
                        v-show="source === 'local'"
                        :revision="worksRevision"
                        @select="onSelectWork"
                        @download="requestDownload"
                        @notice="notice = $event"
                        @total="worksTotal = $event"
                    />
                    <!-- 在线推荐流：推荐 / 热门 / 最新三个小 tab，滚动无限加载。 -->
                    <KeepAlive>
                        <PixivFeedPanel
                            v-if="source === 'online'"
                            :revision="onlineRevision"
                            :configured="configured"
                            :feed-kind="feedKind"
                            :feed-nonce="feedNonce"
                            active
                            @select="onSelectIllust"
                            @download="requestDownload"
                            @notice="notice = $event"
                            @need-login="authorizePixiv"
                            @error="onPanelError"
                            @recovered="onPanelRecovered"
                        />
                    </KeepAlive>
                </div>

                <!-- 作者与标签各自独立成页，不再挤在作品库侧栏。 -->
                <PixivAuthorsPage
                    v-else-if="mode === 'library' && section === 'authors'"
                    :revision="worksRevision"
                    :source="source"
                    @select="openAuthor"
                />

                <PixivTagsPage
                    v-else-if="mode === 'library' && section === 'tags'"
                    :revision="worksRevision"
                    :source="source"
                    @select="openTag"
                />
                <!-- 子视图用 KeepAlive 缓存：返回时不再重建列表，已加载页与滚动位置一起保留。 -->
                <KeepAlive>
                    <PixivSearchPanel
                        v-if="mode === 'search'"
                        :source="source"
                        :word="searchWord"
                        :configured="configured"
                        :revision="searchRevision"
                        @select="onSelectIllust"
                        @download="requestDownload"
                        @need-login="authorizePixiv"
                        @error="onPanelError"
                        @recovered="onPanelRecovered"
                        @related-author="openAuthor"
                    />
                </KeepAlive>
                <KeepAlive :max="6">
                    <PixivAuthorPage
                        v-if="mode === 'author' && authorTarget"
                        :key="'author:' + authorTarget.userId"
                        :user-id="authorTarget.userId"
                        :user-name="authorTarget.userName"
                        :online="authorTarget.online"
                        :source="source"
                        :revision="worksRevision"
                        :profile-revision="profileRevision"
                        :syncing="syncing"
                        @back="goBack"
                        @select="onSelectIllust"
                        @download="requestDownload"
                        @notice="notice = $event"
                        @error="onPanelError"
                        @recovered="onPanelRecovered"
                        @related-author="openAuthor"
                    />
                </KeepAlive>
                <KeepAlive :max="6">
                    <PixivTagPage
                        v-if="mode === 'tag'"
                        :key="'tag:' + tagTarget"
                        :tag="tagTarget"
                        :source="source"
                        :revision="worksRevision"
                        :profile-revision="profileRevision"
                        :syncing="syncing"
                        @back="goBack"
                        @select="onSelectIllust"
                        @download="requestDownload"
                        @notice="notice = $event"
                        @error="onPanelError"
                        @recovered="onPanelRecovered"
                        @related-author="openAuthor"
                    />
                </KeepAlive>
                <KeepAlive :max="4">
                    <PixivSeriesPage
                        v-if="mode === 'series' && seriesTarget"
                        :key="'series:' + seriesTarget.id"
                        :series-id="seriesTarget.id"
                        :series-title="seriesTarget.title"
                        :author-id="seriesTarget.authorId"
                        :author-name="seriesTarget.authorName"
                        :works="seriesTarget.works"
                        :source="source"
                        :revision="worksRevision"
                        :syncing="syncing"
                        @back="goBack"
                        @select="onSelectIllust"
                        @download="requestDownload"
                        @notice="notice = $event"
                        @error="onPanelError"
                        @recovered="onPanelRecovered"
                        @related-author="openAuthor"
                    />
                </KeepAlive>
                <KeepAlive :max="4">
                    <PixivMePanel
                        v-if="mode === 'me'"
                        :key="'me:' + meTab"
                        :initial-tab="meTab"
                        :configured="configured"
                        @back="goBack"
                        @select="onSelectIllust"
                        @author="openAuthor({ ...$event, online: true })"
                        @browse="openSection('works')"
                    />
                </KeepAlive>
            </div>
        </div>

        <PixivWorkViewer
            :illust-id="viewerIllustId"
            :seed="viewerSeed"
            :queue="viewerQueue"
            :queue-index="viewerQueueIndex"
            :queue-has-more="viewerHasMore"
            @close="closeViewer"
            @request-more="onViewerRequestMore"
            @download="requestDownload"
            @tag="openTagFromViewer"
            @open-series="openSeriesFromViewer"
            @open-related="openRelatedWork"
        />

        <PixivDownloadDialog
            :open="downloadOpen"
            :illust-ids="downloadIds"
            @update:open="downloadOpen = $event"
            @done="onDownloadDone"
        />

        <!-- 切换 / 退出账号属破坏性操作：先确认，再执行。 -->
        <PxDialog
            :open="accountAction !== null"
            :title="accountAction === 'switch' ? t('pixiv.account.switch') : t('pixiv.logout')"
            :ok-text="t('common.confirm')"
            :cancel-text="t('common.cancel')"
            :confirm-loading="loggingOut"
            @confirm="confirmAccountAction"
            @cancel="accountAction = null"
        >
            <p>
                {{
                    accountAction === 'switch'
                        ? t('pixiv.account.switchConfirm')
                        : t('pixiv.logoutConfirm')
                }}
            </p>
        </PxDialog>
    </section>
</template>

<style scoped>
.pixiv {
    display: flex;
    flex: 1;
    min-width: 0;
    min-height: 0;
    flex-direction: column;
    gap: var(--px-space-12);
    overflow: hidden;
}

/* 页边距由页头给出，正文只补左右与底部，与其它顶层页面的节奏保持一致。 */
.pixiv__body,
.pixiv__alert {
    margin-inline: var(--px-page-gutter);
}

/* 顶栏搜索组：输入框与搜索按钮同一行，宽度随可用空间伸缩。 */
.pixiv__search {
    display: flex;
    max-width: 360px;
    min-width: 160px;
    flex: 1 1 200px;
    align-items: center;
    gap: var(--px-space-8);
}

/* 联想面板以搜索框为定位基准，浮在正文之上。 */
.pixiv__search-box {
    position: relative;
    display: flex;
    flex: 1 1 auto;
    align-items: center;
    gap: var(--px-space-8);
}

.pixiv__suggest {
    position: absolute;
    top: calc(100% + var(--px-space-4));
    right: 0;
    left: 0;
    z-index: 30;
    display: flex;
    max-height: 320px;
    flex-direction: column;
    padding: var(--px-space-4);
    overflow-y: auto;
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-12);
    background: var(--px-color-bg-1);
    box-shadow: var(--px-shadow-2);
}

.pixiv__suggest-title {
    margin: var(--px-space-4) var(--px-space-8);
    color: var(--px-color-text-3);
    font-size: var(--px-font-size-11);
}

.pixiv__suggest-item {
    padding: var(--px-space-4) var(--px-space-8);
    border: none;
    border-radius: var(--px-radius-8);
    background: transparent;
    color: var(--px-color-text-1);
    cursor: pointer;
    font-family: inherit;
    font-size: var(--px-font-size-14);
    text-align: left;
}

.pixiv__suggest-item:hover {
    background: var(--px-color-bg-2);
}

.pixiv__body {
    display: grid;
    flex: 1;
    min-height: 0;
    grid-template-columns: minmax(0, 1fr);
    gap: var(--px-space-16);
    margin-block-end: var(--px-page-gutter);
}

/* 宽屏并排：主区固定为可伸缩列，侧栏定宽，两者各自滚动。 */
.pixiv__body--aside {
    grid-template-columns: minmax(0, 1fr) 320px;
}

.pixiv__main {
    position: relative;
    display: flex;
    min-width: 0;
    min-height: 0;
    flex-direction: column;
    gap: var(--px-space-12);
}

/* 作品库常驻层：与其它子视图一样占满主区，切走时不销毁列表。 */
.pixiv__view {
    display: flex;
    min-height: 0;
    flex: 1;
    flex-direction: column;
    gap: var(--px-space-12);
}

/*
 * 隐藏但保留布局：display:none 会让内部滚动容器的 clientHeight/scrollHeight 归零，
 * 触底触发器会把「距底部 0」当成触底，在后台把列表一页页补完。
 */
.pixiv__view--hidden {
    position: absolute;
    visibility: hidden;
    pointer-events: none;
    inset: 0;
}

.pixiv__aside {
    display: flex;
    min-height: 0;
    flex-direction: column;
    overflow-y: auto;
    padding: var(--px-space-12);
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-20);
    background: var(--px-color-bg-1);
}

.pixiv__login {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--px-space-12);
    padding: var(--px-space-12) var(--px-space-16);
    border: 1px solid var(--px-color-border-subtle);
    border-radius: var(--px-radius-16);
    background: var(--px-color-bg-1);
}

.pixiv__login-text {
    display: flex;
    min-width: 0;
    flex-direction: column;
    gap: var(--px-space-2);
}

.pixiv__login-title {
    color: var(--px-color-text-1);
    font-size: var(--px-font-size-14);
    font-weight: var(--px-font-weight-medium);
}

/* 授权入口成组：等待期间「取消登录」紧挨主按钮，不撑开右侧留白。 */
.pixiv__login-actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--px-space-8);
    margin-inline-start: auto;
}

.pixiv__alert {
    display: flex;
    align-items: center;
    gap: var(--px-space-8);
    margin-block: 0;
    color: var(--px-color-danger-fg);
    font-size: var(--px-font-size-12);
}

.pixiv__alert--ok {
    color: var(--px-color-success-fg);
}

/* 窄屏浮层：与详情抽屉同一套材质与动效。 */
.pixiv-sheet {
    position: fixed;
    z-index: var(--px-z-overlay);
    display: flex;
    inset: 0;
    justify-content: flex-end;
    -webkit-app-region: no-drag;
}

.pixiv-sheet__scrim {
    position: absolute;
    background: var(--px-color-media-veil);
    inset: 0;
}

.pixiv-sheet__panel {
    position: relative;
    display: flex;
    width: min(320px, 100%);
    box-sizing: border-box;
    flex-direction: column;
    gap: var(--px-space-12);
    padding: var(--px-space-16);
    border-inline-start: 1px solid var(--px-material-hairline);
    background: var(--px-material-thick-bg);
    box-shadow: var(--px-shadow-3);
    backdrop-filter: blur(var(--px-material-thick-blur)) saturate(var(--px-material-saturate));
    -webkit-backdrop-filter: blur(var(--px-material-thick-blur))
        saturate(var(--px-material-saturate));
}

.pixiv-sheet__head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--px-space-8);
}

.pixiv-sheet__title {
    margin: 0;
    font-size: var(--px-font-size-16);
    font-weight: var(--px-font-weight-bold);
}

.pixiv-sheet-enter-active,
.pixiv-sheet-leave-active {
    transition: opacity var(--px-motion-fast) var(--px-ease-standard);
}

.pixiv-sheet-enter-active .pixiv-sheet__panel,
.pixiv-sheet-leave-active .pixiv-sheet__panel {
    transition: transform var(--px-motion-base) var(--px-ease-emphasized);
}

.pixiv-sheet-enter-from,
.pixiv-sheet-leave-to {
    opacity: 0;
}

.pixiv-sheet-enter-from .pixiv-sheet__panel,
.pixiv-sheet-leave-to .pixiv-sheet__panel {
    transform: translateX(var(--px-space-32));
}

@media (prefers-reduced-motion: reduce) {
    .pixiv__bar-fill {
        transition: none;
    }

    .pixiv-sheet-enter-active,
    .pixiv-sheet-leave-active,
    .pixiv-sheet-enter-active .pixiv-sheet__panel,
    .pixiv-sheet-leave-active .pixiv-sheet__panel {
        transition: none;
    }
}
/* 离线胶囊：与来源切换同一行，说明当前看到的是本地数据而不是在线结果。 */
.pixiv__offline-pill {
    padding: 0 var(--px-space-8);
    border: 1px solid var(--px-color-warning);
    border-radius: var(--px-radius-full);
    color: var(--px-color-warning-fg);
    font-size: var(--px-font-size-12);
    line-height: 20px;
}
</style>
