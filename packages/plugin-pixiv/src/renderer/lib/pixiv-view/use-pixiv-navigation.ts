import {
    computed,
    onActivated,
    onBeforeUnmount,
    onDeactivated,
    onMounted,
    ref,
    type ComputedRef,
    type Ref,
} from 'vue'
import type { PixivWorkSummary } from '@picturex/contracts'
import { APP_EVENTS, appEventDetail } from '@picturex/renderer/lib/app-events'
import { t } from '@picturex/renderer/lib/i18n'
import * as navigation from '@picturex/renderer/lib/navigation'
import {
    registerHistoryForwardInterceptor,
    registerHistoryInterceptor,
} from '@picturex/renderer/lib/history'
import type { PixivSection } from '../pixiv-section'
import {
    consumePendingPixivAuthor,
    consumePendingPixivTag,
    OPEN_PIXIV_AUTHOR_EVENT,
    OPEN_PIXIV_TAG_EVENT,
} from '../pixiv-navigation'
import { usePixivScroll } from './use-pixiv-scroll'

/** Pixiv 子视图。 */
type PixivMode = 'library' | 'author' | 'tag' | 'search' | 'me' | 'series'

/** 系列页目标：系列信息与调用方已拿到的本地篇章。 */
export interface PixivSeriesTarget {
    /** 系列 ID */
    id: string
    /** 系列标题 */
    title: string
    /** 系列作者 ID */
    authorId: string
    /** 系列作者昵称 */
    authorName: string
    /** 系列内的本地作品，由调用方从系列索引里取出 */
    works: PixivWorkSummary[]
}

/** 作者页目标。 */
interface PixivAuthorTarget {
    /** 作者键：数字作者 ID，或 `name:<昵称>` */
    userId: string
    /** 显示名 */
    userName: string
    /** 是否具备上游 ID；false 表示只有本地数据 */
    online: boolean
}

/** 模式栈与导航组合式的参数。 */
export interface UsePixivNavigationOptions {
    /** 当前来源象限 */
    source: Ref<'local' | 'online'>
    /** 已提交的搜索关键词 */
    searchWord: Ref<string>
    /** 是否已登录 Pixiv */
    configured: ComputedRef<boolean>
    /** 作品库完整总数 */
    worksTotal: Ref<number>
    /** 关闭作品查看器 */
    closeViewer: () => void
}

/** 一条可回放的路由快照。 */
interface PixivRouteSnapshot {
    /** 一级分区 */
    readonly section: PixivSection
    /** 子视图 */
    readonly mode: PixivMode
    /** 作者页目标 */
    readonly authorTarget: PixivAuthorTarget | null
    /** 标签页目标 */
    readonly tagTarget: string
    /** 系列页目标 */
    readonly seriesTarget: PixivSeriesTarget | null
    /** 我的主页页签 */
    readonly meTab: 'bookmarks' | 'following' | 'followers' | 'history'
}

/** 模式栈与导航状态。 */
export interface PixivNavigationState {
    /** 当前一级分区 */
    section: Ref<PixivSection>
    /** 切换一级分区 */
    openSection: (next: PixivSection) => void
    /** 回到数据首页 */
    resetToHome: () => void
    /** 是否有内部后退记录 */
    canGoBack: ComputedRef<boolean>
    /** 是否有内部前进记录 */
    canGoForward: ComputedRef<boolean>
    /** 页面内部前进 */
    goForward: () => boolean
    /** 当前子视图 */
    mode: Ref<PixivMode>
    /** 当前作者页目标 */
    authorTarget: Ref<PixivAuthorTarget | null>
    /** 当前标签页目标 */
    tagTarget: Ref<string>
    /** 当前系列页目标 */
    seriesTarget: Ref<PixivSeriesTarget | null>
    /** 我的主页默认页签 */
    meTab: Ref<'bookmarks' | 'following' | 'followers' | 'history'>
    /** 页头副标题 */
    subtitle: ComputedRef<string>
    /** 模板 ref 写入函数：滚动记忆从这里找当前可见子视图的滚动容器 */
    setMainRef: (value: unknown) => void
    /** 记录当前滚动位置 */
    saveScroll: () => void
    /** 进入子视图并记下来源，返回时按栈回退 */
    navigateTo: (next: PixivMode) => void
    /** 返回上一级；栈空时回到作品库/首页，返回是否消费 */
    goBack: () => boolean
    /** 进入我的主页 */
    openMe: (tab?: 'bookmarks' | 'following' | 'followers' | 'history') => void
    /** 进入作者页 */
    openAuthor: (author: PixivAuthorTarget) => void
    /** 用作者键打开作者页 */
    openAuthorByKey: (key: string) => void
    /** 进入标签页 */
    openTag: (tag: string) => void
    /** 进入系列页 */
    openSeries: (target: PixivSeriesTarget) => void
    /** 打开设置页让用户登录 Pixiv */
    gotoSettings: () => void
}

/** 仅本地作者键的前缀：`name:<昵称>`，这类作者没有上游 ID。 */
const localAuthorPrefix = 'name:'

/**
 * 管理 Pixiv 的模式栈、子视图目标、页头文案与作者页跳转请求。
 *
 * 子视图按栈回退；滚动位置与作者页跳转请求也归这里，
 * 因为二者都以「当前子视图 + 对象键 + 来源」为键。
 *
 * @param options 来源、搜索词与查看器关闭回调
 * @returns 模式栈、目标、文案与导航方法
 */
export function usePixivNavigation(options: UsePixivNavigationOptions): PixivNavigationState {
    /** 当前一级分区：首页、作品、作者、标签。 */
    const section = ref<PixivSection>('home')
    /** 后退栈：每次站内跳转前记录当前路由。 */
    const backStack = ref<PixivRouteSnapshot[]>([])
    /** 前进栈：后退时把当前路由压进去。 */
    const forwardStack = ref<PixivRouteSnapshot[]>([])
    /** 当前子视图。 */
    const mode = ref<PixivMode>('library')
    /** 当前作者页目标。 */
    const authorTarget = ref<PixivAuthorTarget | null>(null)
    /** 当前标签页目标。 */
    const tagTarget = ref('')
    /** 当前系列页目标。 */
    const seriesTarget = ref<PixivSeriesTarget | null>(null)
    /** 我的主页默认页签。 */
    const meTab = ref<'bookmarks' | 'following' | 'followers' | 'history'>('bookmarks')

    /**
     * 当前路由快照；目标对象做浅拷贝，避免后续改写污染历史。
     *
     * @returns 路由快照
     */
    function snapshot(): PixivRouteSnapshot {
        return {
            section: section.value,
            mode: mode.value,
            authorTarget: authorTarget.value ? { ...authorTarget.value } : null,
            tagTarget: tagTarget.value,
            seriesTarget: seriesTarget.value
                ? { ...seriesTarget.value, works: [...seriesTarget.value.works] }
                : null,
            meTab: meTab.value,
        }
    }

    /**
     * 回放一条历史快照。
     *
     * @param route 路由快照
     * @returns 无
     */
    function restore(route: PixivRouteSnapshot): void {
        section.value = route.section
        mode.value = route.mode
        authorTarget.value = route.authorTarget ? { ...route.authorTarget } : null
        tagTarget.value = route.tagTarget
        seriesTarget.value = route.seriesTarget
            ? { ...route.seriesTarget, works: [...route.seriesTarget.works] }
            : null
        meTab.value = route.meTab
    }

    /**
     * 站内跳转前记录当前路由，并清空前进分支。
     *
     * @returns 无
     */
    function rememberRoute(): void {
        backStack.value.push(snapshot())
        forwardStack.value = []
    }

    /**
     * 进入子视图并记下来源，返回时按栈回退。
     *
     * @param next 目标子视图
     * @returns 无
     */
    function navigateTo(next: PixivMode): void {
        if (next === mode.value) {
            return
        }
        rememberRoute()
        mode.value = next
    }

    /**
     * 切换一级分区。
     *
     * @param next 目标分区
     * @returns 无
     */
    function openSection(next: PixivSection): void {
        if (next === section.value && mode.value === 'library') {
            return
        }
        rememberRoute()
        section.value = next
        mode.value = 'library'
    }

    /** 回到数据首页并清空站内前进分支。 */
    function resetToHome(): void {
        if (mode.value === 'library' && section.value === 'home') {
            return
        }
        rememberRoute()
        section.value = 'home'
        mode.value = 'library'
    }

    /**
     * 返回上一级：优先站内历史，其次子视图，最后回首页。
     *
     * @returns 是否消费了这次后退
     */
    function goBack(): boolean {
        const previous = backStack.value.pop()
        if (previous) {
            forwardStack.value.push(snapshot())
            restore(previous)
            return true
        }
        if (mode.value !== 'library') {
            forwardStack.value.push(snapshot())
            mode.value = 'library'
            return true
        }
        if (section.value !== 'home') {
            forwardStack.value.push(snapshot())
            section.value = 'home'
            return true
        }
        return false
    }

    /**
     * 前进一步：回放后退时压入的路由。
     *
     * @returns 是否消费了这次前进
     */
    function goForward(): boolean {
        const next = forwardStack.value.pop()
        if (!next) {
            return false
        }
        backStack.value.push(snapshot())
        restore(next)
        return true
    }

    /**
     * 进入我的主页。
     *
     * @param tab 默认页签
     * @returns 无
     */
    function openMe(tab: 'bookmarks' | 'following' | 'followers' | 'history' = 'bookmarks'): void {
        options.closeViewer()
        if (mode.value === 'me' && meTab.value === tab) {
            return
        }
        rememberRoute()
        meTab.value = tab
        mode.value = 'me'
    }

    /**
     * 进入作者页。
     *
     * @param author 作者键、显示名与是否具备上游 ID
     * @returns 无
     */
    function openAuthor(author: PixivAuthorTarget): void {
        if (mode.value === 'author' && authorTarget.value?.userId === author.userId) {
            return
        }
        rememberRoute()
        authorTarget.value = { ...author }
        mode.value = 'author'
    }

    /**
     * 用作者键打开作者页；`name:<昵称>` 键没有上游 ID，只能浏览本地作品。
     *
     * @param key 作者键：数字作者 ID，或 `name:<昵称>`
     * @returns 无
     */
    function openAuthorByKey(key: string): void {
        const local = key.startsWith(localAuthorPrefix)
        rememberRoute()
        authorTarget.value = {
            userId: key,
            userName: local ? key.slice(localAuthorPrefix.length) : key,
            online: !local,
        }
        mode.value = 'author'
    }

    /**
     * 进入标签页。
     *
     * @param tag 标签原文
     * @returns 无
     */
    function openTag(tag: string): void {
        if (mode.value === 'tag' && tagTarget.value === tag) {
            return
        }
        rememberRoute()
        tagTarget.value = tag
        mode.value = 'tag'
    }

    /**
     * 进入系列页。
     *
     * 系列是本地索引的聚合结果：篇章由调用方一并传入，来源仍跟随顶栏开关；
     * 在线象限不提供系列列表，页面会给出说明而不是报错。
     *
     * @param target 系列信息与已取到的本地篇章
     * @returns 无
     */
    function openSeries(target: PixivSeriesTarget): void {
        rememberRoute()
        seriesTarget.value = { ...target, works: [...target.works] }
        mode.value = 'series'
    }

    /**
     * 打开设置页让用户登录 Pixiv。
     *
     * @returns 无
     */
    function gotoSettings(): void {
        navigation.requestView('settings')
    }

    /** 页头副标题：作品库给总数，子视图给当前对象名。 */
    const subtitle = computed<string>(() => {
        if (mode.value === 'search') {
            return t('pixiv.search.subtitle', { word: options.searchWord.value })
        }
        if (mode.value === 'author') {
            return t('pixiv.author.subtitle', {
                name: authorTarget.value?.userName ?? authorTarget.value?.userId ?? '',
            })
        }
        if (mode.value === 'tag') {
            return t('pixiv.tag.subtitle', { name: tagTarget.value })
        }
        if (mode.value === 'series') {
            return t('pixiv.series.subtitle', { name: seriesTarget.value?.title ?? '' })
        }
        return options.configured.value
            ? t('pixiv.subtitle', { count: options.worksTotal.value })
            : t('pixiv.subtitleLocal', { count: options.worksTotal.value })
    })

    /**
     * 滚动记忆键：子视图 + 对象键 + 来源。
     *
     * 同一作者在本地/在线两个象限各有各的位置；搜索按关键词、我的主页按页签分开记。
     */
    const viewScrollKey = computed<string>(() => {
        switch (mode.value) {
            case 'author':
                return `pixiv:author:${authorTarget.value?.userId ?? ''}:${options.source.value}`
            case 'tag':
                return `pixiv:tag:${tagTarget.value}:${options.source.value}`
            case 'series':
                return `pixiv:series:${seriesTarget.value?.id ?? ''}:${options.source.value}`
            case 'search':
                return `pixiv:search:${options.searchWord.value}:${options.source.value}`
            case 'me':
                return `pixiv:me:${meTab.value}`
            default:
                return `pixiv:${section.value}:${options.source.value}`
        }
    })

    const scroll = usePixivScroll({ key: () => viewScrollKey.value })

    /**
     * 取走待打开的作者键。
     *
     * @returns 作者键；没有待处理请求时为 null
     */
    function takePendingAuthorKey(): string | null {
        const key = consumePendingPixivAuthor()
        return typeof key === 'string' && key.trim() !== '' ? key.trim() : null
    }

    /**
     * 消费作者页跳转请求并直接打开作者页。
     *
     * 只有「仅本地键」的作者才把象限拉回「本地」，数字作者 ID 尊重当前来源。
     *
     * @returns 是否消费到请求
     */
    function consumePendingAuthor(): boolean {
        const key = takePendingAuthorKey()
        if (key === null) {
            return false
        }
        if (key.startsWith(localAuthorPrefix)) {
            options.source.value = 'local'
        }
        openAuthorByKey(key)
        return true
    }

    /**
     * 消费标签页跳转请求并直接打开标签页。
     *
     * @returns 是否消费到请求
     */
    function consumePendingTag(): boolean {
        const tag = consumePendingPixivTag()
        const value = typeof tag === 'string' ? tag.trim() : ''
        if (value === '') {
            return false
        }
        openTag(value)
        return true
    }

    /**
     * 消费作者页跳转请求并收起查看器。
     *
     * 只有真的取到待办作者键才收起查看器：菜单里的「补全资料」等「已在作者页」的请求
     * 不会带待办键，不能顺手把正在看的图片关掉。
     *
     * @returns 无
     */
    function consumePendingAuthorAndCloseViewer(): void {
        const opened = consumePendingAuthor()
        if (opened) {
            options.closeViewer()
            return
        }
        if (mode.value === 'author') {
            options.closeViewer()
        }
    }

    /**
     * 消费标签页跳转请求并收起查看器。
     *
     * @returns 无
     */
    function consumePendingTagAndCloseViewer(): void {
        if (consumePendingTag()) {
            options.closeViewer()
        }
    }

    /**
     * 主壳切换视图时兜底再消费一次跨视图请求。
     *
     * @param event 导航事件
     * @returns 无
     */
    function onNavigateRequest(event: Event): void {
        const detail = (event as CustomEvent<unknown>).detail
        if (detail !== 'pixiv') {
            return
        }
        if (consumePendingAuthor()) {
            return
        }
        consumePendingTag()
    }

    /**
     * 绑定页面级全局监听。
     *
     * 页面被 KeepAlive 缓存后不会卸载，切走时必须解绑，切回时再挂上。
     *
     * @returns 无
     */
    /** 历史拦截注销函数。 */
    let unregisterBack: (() => void) | null = null
    let unregisterForward: (() => void) | null = null

    /**
     * 侧栏点击 Pixiv：回到数据首页。
     *
     * @param event 导航事件
     * @returns 无
     */
    function onNavHome(event: Event): void {
        if (appEventDetail(event) === 'pixiv') {
            resetToHome()
        }
    }

    function bindNavigationListeners(): void {
        // 系统唤醒或从其它视图返回时，可能有待打开的作者页 / 标签页请求。
        window.addEventListener(APP_EVENTS.resume, consumePendingAuthorAndCloseViewer)
        window.addEventListener(APP_EVENTS.resume, consumePendingTagAndCloseViewer)
        // 其它视图挂起的跨视图请求：切回本页时要再消费一次。
        window.addEventListener(OPEN_PIXIV_AUTHOR_EVENT, consumePendingAuthorAndCloseViewer)
        window.addEventListener(OPEN_PIXIV_TAG_EVENT, consumePendingTagAndCloseViewer)
        window.addEventListener(navigation.NAVIGATE_EVENT, onNavigateRequest)
        window.addEventListener(APP_EVENTS.navHome, onNavHome)
        // 页面内部先消费鼠标侧键 / Alt+方向键；消费不了再交给主壳的视图历史。
        unregisterBack?.()
        unregisterForward?.()
        unregisterBack = registerHistoryInterceptor(goBack)
        unregisterForward = registerHistoryForwardInterceptor(goForward)
    }

    /**
     * 解绑页面级全局监听。
     *
     * @returns 无
     */
    function unbindNavigationListeners(): void {
        window.removeEventListener(APP_EVENTS.resume, consumePendingAuthorAndCloseViewer)
        window.removeEventListener(APP_EVENTS.resume, consumePendingTagAndCloseViewer)
        window.removeEventListener(OPEN_PIXIV_AUTHOR_EVENT, consumePendingAuthorAndCloseViewer)
        window.removeEventListener(OPEN_PIXIV_TAG_EVENT, consumePendingTagAndCloseViewer)
        window.removeEventListener(navigation.NAVIGATE_EVENT, onNavigateRequest)
        window.removeEventListener(APP_EVENTS.navHome, onNavHome)
        unregisterBack?.()
        unregisterForward?.()
        unregisterBack = null
        unregisterForward = null
    }

    onMounted(() => {
        bindNavigationListeners()
        if (!consumePendingAuthor()) {
            consumePendingTag()
        }
    })

    onActivated(() => {
        bindNavigationListeners()
        // 导航请求在切换瞬间发出时本页还在缓存里，激活后补消费一次。
        if (!consumePendingAuthor()) {
            consumePendingTag()
        }
    })

    onDeactivated(unbindNavigationListeners)

    onBeforeUnmount(unbindNavigationListeners)

    /** 站内是否还有可后退的路由。 */
    const canGoBack = computed<boolean>(
        () => backStack.value.length > 0 || mode.value !== 'library' || section.value !== 'home',
    )
    /** 站内是否还有可前进的路由。 */
    const canGoForward = computed<boolean>(() => forwardStack.value.length > 0)

    return {
        section,
        openSection,
        resetToHome,
        canGoBack,
        canGoForward,
        goForward,
        mode,
        authorTarget,
        tagTarget,
        seriesTarget,
        meTab,
        subtitle,
        setMainRef: scroll.setMainRef,
        saveScroll: scroll.save,
        navigateTo,
        goBack,
        openMe,
        openAuthor,
        openAuthorByKey,
        openTag,
        openSeries,
        gotoSettings,
    }
}
