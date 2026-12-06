<script setup lang="ts">
import { ref, watch } from 'vue'
import {
    PxButton,
    PxIcon,
    PxIconButton,
    PxInput,
    PxPageHeader,
    PxSkeleton,
    PxStatePanel,
} from '@picturex/ui'
import PixivAccountCard from '../components/pixiv/PixivAccountCard.vue'
import PixivAuthorPage from '../components/pixiv/PixivAuthorPage.vue'
import PixivDownloadDialog from '../components/pixiv/PixivDownloadDialog.vue'
import PixivFeedPanel from '../components/pixiv/PixivFeedPanel.vue'
import PixivFilterPanel from '../components/pixiv/PixivFilterPanel.vue'
import PixivMePanel from '../components/pixiv/PixivMePanel.vue'
import PixivSearchPanel from '../components/pixiv/PixivSearchPanel.vue'
import PixivSeriesPage from '../components/pixiv/PixivSeriesPage.vue'
import PixivSourceSwitch from '../components/pixiv/PixivSourceSwitch.vue'
import PixivTagPage from '../components/pixiv/PixivTagPage.vue'
import PixivWorkViewer from '../components/pixiv/PixivWorkViewer.vue'
import PixivWorksPanel from '../components/pixiv/PixivWorksPanel.vue'
import { loginPixivCode } from '../api/pixiv'
import { t } from '@picturex/renderer/lib/i18n'
import { describeIpcError } from '@picturex/renderer/lib/ipc-error'
import { usePixivData } from '../lib/pixiv-view/use-pixiv-data'
import { usePixivDownload } from '../lib/pixiv-view/use-pixiv-download'
import { usePixivFilters } from '../lib/pixiv-view/use-pixiv-filters'
import { usePixivNavigation } from '../lib/pixiv-view/use-pixiv-navigation'
import { usePixivOnlineFallback } from '../lib/pixiv-view/use-pixiv-online-fallback'
import { usePixivSearch } from '../lib/pixiv-view/use-pixiv-search'
import { usePixivSource } from '../lib/pixiv-view/use-pixiv-source'
import { usePixivSync } from '../lib/pixiv-view/use-pixiv-sync'
import { usePixivViewer } from '../lib/pixiv-view/use-pixiv-viewer'
import { setPixivOfflineMode } from '../lib/pixiv-offline'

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

const {
    worksTotal,
    worksRevision,
    onlineRevision,
    filtersRevision,
    profileRevision,
    bumpData,
    bumpWorks,
} = usePixivData()
const { status, error, loaded, configured, accountRevision, source, offlineFallback, loadStatus } =
    usePixivSource({ ready: () => props.ready })

// 本地模式与在线内容彻底隔离：组件只读取这个开关，不再各自判断。
watch(source, (value) => setPixivOfflineMode(value === 'local'), { immediate: true })
const { onPanelError, onPanelRecovered } = usePixivOnlineFallback({ source, notice })
const { syncing, syncDone, syncTotal, syncNote, syncError, syncPercent, syncText, syncLibrary } =
    usePixivSync({ reloadStatus: loadStatus, bumpData, bumpWorks })
const { downloadOpen, downloadIds, downloadNote, requestDownload, onDownloadDone } =
    usePixivDownload({ bumpData })
const { wide, asideOpen, filtersMounted, asideLabel, toggleAside, closeAside, scheduleFilters } =
    usePixivFilters()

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
    authorTarget,
    tagTarget,
    seriesTarget,
    meTab,
    subtitle,
    saveScroll,
    setMainRef,
    goBack,
    openMe,
    openAuthor,
    openTag,
    openSeries,
    gotoSettings,
} = navigationState
const { searchInput, setSearchField, searchWord, searchRevision, submitSearch, exitSearch } = search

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
</script>

<template>
    <section class="pixiv">
        <PxPageHeader variant="fixed" :title="t('pixiv.title')" :subtitle="subtitle">
            <template #actions>
                <!-- 搜索框钉在顶栏：回车或点搜索按钮进入搜索视图，返回按钮退出到上一象限。 -->
                <PxIconButton
                    v-if="mode === 'search'"
                    :label="t('pixiv.search.exit')"
                    @click="exitSearch"
                >
                    <PxIcon name="back" :size="16" />
                </PxIconButton>
                <div class="pixiv__search">
                    <PxInput
                        :ref="setSearchField"
                        v-model="searchInput"
                        :placeholder="t('pixiv.searchPlaceholder')"
                        @keydown.enter="submitSearch"
                    />
                    <PxIconButton :label="t('pixiv.search.submit')" @click="submitSearch">
                        <PxIcon name="search" :size="16" />
                    </PxIconButton>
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
                <!-- 作者与标签侧栏只服务本地作品库：在线象限、子视图与搜索里隐藏。 -->
                <PxIconButton
                    v-if="mode === 'library' && source === 'local'"
                    :label="asideLabel"
                    @click="toggleAside"
                >
                    <PxIcon name="filter" :size="16" />
                </PxIconButton>
                <!-- 账号信息卡固定在右上角：头像即入口，未登录时是登录按钮。 -->
                <PixivAccountCard
                    :configured="configured"
                    :fallback-name="status?.userName ?? null"
                    :revision="accountRevision"
                    :authorizing="authorizing"
                    @me="openMe"
                    @sync="syncLibrary"
                    @settings="gotoSettings"
                    @signin="authorizePixiv"
                    @cancel="cancelAuthorize"
                />
            </template>
        </PxPageHeader>

        <!-- 同步进度：有当前条目时显示「正在同步：xxx」，否则退回通用文案。 -->
        <div v-if="syncing" class="pixiv__progress" role="status" aria-live="polite">
            <span class="pixiv__progress-text">{{ syncText }}</span>
            <span v-if="syncTotal > 0" class="pixiv__progress-count">
                {{ t('pixiv.syncCount', { done: syncDone, total: syncTotal }) }}
            </span>
            <span class="pixiv__bar" aria-hidden="true">
                <span class="pixiv__bar-fill" :style="{ width: `${String(syncPercent)}%` }" />
            </span>
        </div>

        <p v-if="authError" class="pixiv__alert" role="alert">{{ authError }}</p>
        <p v-if="syncError" class="pixiv__alert" role="alert">{{ syncError }}</p>
        <p v-else-if="syncNote" class="pixiv__alert pixiv__alert--ok" role="status">
            {{ syncNote }}
        </p>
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

        <div
            v-else
            class="pixiv__body"
            :class="{
                'pixiv__body--aside': mode === 'library' && source === 'local' && wide && asideOpen,
            }"
        >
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

                <!-- 作品库常驻：切去子视图再回来，已加载页与滚动位置都还在。 -->
                <!-- 隐藏时保留布局而不是 display:none：滚动容器高度归零会让触底触发器误判并连续补页。 -->
                <div class="pixiv__view" :class="{ 'pixiv__view--hidden': mode !== 'library' }">
                    <!-- 本地作品库：搜索、筛选、分页照旧；工具栏最右侧挂「本地 / 在线」滑块。 -->
                    <!-- 面板常驻但用 v-show 收笔：切到在线再切回来时保留搜索词、排序与滚动位置。 -->
                    <PixivWorksPanel
                        v-show="source === 'local'"
                        :revision="worksRevision"
                        @select="onSelectWork"
                        @download="requestDownload"
                        @notice="notice = $event"
                        @total="worksTotal = $event"
                        @ready="scheduleFilters"
                    />
                    <!-- 在线推荐流：推荐 / 热门 / 最新三个小 tab，滚动无限加载。 -->
                    <KeepAlive>
                        <PixivFeedPanel
                            v-if="source === 'online'"
                            :revision="onlineRevision"
                            :configured="configured"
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
                    />
                </KeepAlive>
                <KeepAlive :max="4">
                    <PixivMePanel
                        v-if="mode === 'me'"
                        :key="'me:' + meTab"
                        :initial-tab="meTab"
                        @back="goBack"
                        @select="onSelectIllust"
                        @author="openAuthor({ ...$event, online: true })"
                    />
                </KeepAlive>
            </div>

            <aside
                v-if="mode === 'library' && source === 'local' && wide && asideOpen"
                v-px-scrollbar
                class="pixiv__aside"
            >
                <PixivFilterPanel
                    v-if="filtersMounted"
                    :author-id="authorTarget?.userId ?? ''"
                    :tag="tagTarget"
                    :revision="filtersRevision"
                    :source="source"
                    @select-author="openAuthor"
                    @select-tag="openTag"
                />
                <!-- 作品还在首屏加载时侧栏先用骨架占位，聚合查询随后补上。 -->
                <PxSkeleton v-else :rows="6" />
            </aside>
        </div>

        <!-- 窄屏：作者与标签收进右侧浮层，同一份组件复用。 -->
        <Transition name="pixiv-sheet">
            <div
                v-if="mode === 'library' && source === 'local' && !wide && asideOpen"
                class="pixiv-sheet"
                role="dialog"
                aria-modal="true"
                :aria-label="t('pixiv.filter.title')"
            >
                <div class="pixiv-sheet__scrim" @click="closeAside"></div>
                <aside class="pixiv-sheet__panel">
                    <header class="pixiv-sheet__head">
                        <h2 class="pixiv-sheet__title">{{ t('pixiv.filter.title') }}</h2>
                        <PxIconButton :label="t('common.close')" size="small" @click="closeAside">
                            <PxIcon name="close" :size="14" />
                        </PxIconButton>
                    </header>
                    <PixivFilterPanel
                        v-if="filtersMounted"
                        :author-id="authorTarget?.userId ?? ''"
                        :tag="tagTarget"
                        :revision="filtersRevision"
                        :source="source"
                        @select-author="openAuthor"
                        @select-tag="openTag"
                    />
                    <PxSkeleton v-else :rows="6" />
                </aside>
            </div>
        </Transition>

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
        />

        <PixivDownloadDialog
            :open="downloadOpen"
            :illust-ids="downloadIds"
            @update:open="downloadOpen = $event"
            @done="onDownloadDone"
        />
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
.pixiv__progress,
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

.pixiv__progress {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--px-space-8);
    color: var(--px-color-text-2);
    font-size: var(--px-font-size-12);
}

.pixiv__progress-text {
    overflow: hidden;
    max-width: 100%;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.pixiv__progress-count {
    color: var(--px-color-text-3);
    font-variant-numeric: tabular-nums;
}

/* 进度条细到 2px：只在同步时出现，不占版面。 */
.pixiv__bar {
    display: block;
    flex: 1 1 120px;
    height: 2px;
    overflow: hidden;
    border-radius: var(--px-radius-4);
    background: var(--px-color-bg-3);
}

.pixiv__bar-fill {
    display: block;
    height: 100%;
    background: var(--px-color-brand);
    transition: width var(--px-motion-base) var(--px-ease-standard);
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
