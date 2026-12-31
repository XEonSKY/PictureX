// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { PixivMe, PixivUserBrief, PixivUserPage } from '../../../../src/renderer/contracts'
import { registerMessages, unregisterMessages } from '../../../../src/renderer/util/i18n'
import PixivMePanel from '../../../../src/renderer/pixiv/components/PixivMePanel.vue'
import { pixivMessages } from '../../../../src/renderer/pixiv/lib/messages'
import type { PixivHistoryEntry } from '../../../../src/renderer/pixiv/lib/pixiv-history'

const mocks = vi.hoisted(() => ({
    getPixivMe: vi.fn(),
    listMyPixivBookmarks: vi.fn(),
    listPixivBookmarkTags: vi.fn(),
    listPixivFollowing: vi.fn(),
    listPixivFollowers: vi.fn(),
    readPixivHistory: vi.fn(),
}))

vi.mock('../../../../src/renderer/pixiv/api/pixiv', () => ({
    getPixivMe: mocks.getPixivMe,
    listMyPixivBookmarks: mocks.listMyPixivBookmarks,
    listPixivBookmarkTags: mocks.listPixivBookmarkTags,
    listPixivFollowing: mocks.listPixivFollowing,
    listPixivFollowers: mocks.listPixivFollowers,
}))

vi.mock('../../../../src/renderer/pixiv/lib/pixiv-history', () => ({
    readPixivHistory: mocks.readPixivHistory,
}))

/** 关注/粉丝列表的行距：行高 56 + 行间距 4。 */
const USER_STRIDE = 56 + 4

/** 关注/粉丝总数。 */
const FOLLOW_TOTAL = 420

/** 一页用户条数，与组件内的单页条数一致。 */
const USER_PAGE = 30
/** 历史列表一次渲染的窗口条数（与组件内一致）。 */
const HISTORY_PAGE = 60

/**
 * 构造账号资料。
 *
 * @param followingCount 关注数
 * @param followerCount 粉丝数
 * @returns 账号资料
 */
function me(followingCount: number, followerCount: number): PixivMe {
    return {
        userId: '42',
        userName: '账号',
        account: 'account',
        comment: '',
        avatarUrl: null,
        avatarLocalUrl: null,
        coverUrl: null,
        coverLocalUrl: null,
        totalWorks: 0,
        followingCount,
        followerCount,
    }
}

/**
 * 构造用户简要信息。
 *
 * @param index 用户序号
 * @returns 用户简要信息
 */
function user(index: number): PixivUserBrief {
    return {
        userId: String(200_000 + index),
        userName: `用户 ${String(index)}`,
        account: `acc${String(index)}`,
        avatarUrl: null,
        following: false,
    }
}

/**
 * 构造用户分页。
 *
 * @param offset 页起点
 * @param count 本页条数
 * @returns 用户分页
 */
function userPage(offset: number, count: number): PixivUserPage {
    return {
        items: Array.from({ length: count }, (_item, index) => user(offset + index)),
        nextCursor: String(offset + count),
    }
}

/**
 * 构造浏览历史。
 *
 * @param count 条数
 * @returns 历史条目
 */
function historyEntries(count: number): PixivHistoryEntry[] {
    return Array.from({ length: count }, (_item, index) => ({
        illustId: String(300_000 + index),
        title: `作品 ${String(index)}`,
        userName: `作者 ${String(index)}`,
        thumbUrl: null,
        pageCount: 1,
        isUgoira: false,
        viewedAt: 0,
    }))
}

/**
 * 挂载「我的」面板并替换子组件与滚动指令。
 *
 * @param initialTab 进入时的页签
 * @returns 挂载结果
 */
function mountPanel(initialTab: 'bookmarks' | 'following' | 'followers' | 'history') {
    return mount(PixivMePanel, {
        props: { initialTab, configured: true },
        global: {
            directives: { pxScrollbar: {} },
            stubs: {
                PxButton: true,
                PxEmpty: true,
                PxIcon: true,
                PxIconButton: true,
                PxSegmented: true,
                PxSkeleton: true,
                PxStatePanel: true,
                PixivAvatar: true,
                PixivRemoteThumb: true,
                PixivGridView: true,
            },
        },
    })
}

/**
 * 让滚动容器报告指定视口高度。
 *
 * @param element 滚动容器
 * @param height 视口高度
 * @returns 无
 */
function setViewportHeight(element: Element, height: number): void {
    Object.defineProperty(element, 'clientHeight', { configurable: true, value: height })
}

describe('Pixiv 我的面板列表窗口化', () => {
    beforeAll(() => {
        registerMessages('test-pixiv-me', pixivMessages)
    })

    afterAll(() => {
        unregisterMessages('test-pixiv-me')
    })

    afterEach(() => {
        for (const mock of Object.values(mocks)) {
            mock.mockReset()
        }
        mocks.listPixivBookmarkTags.mockResolvedValue({ items: [] })
    })

    it('收藏页签读取收藏列表并把作品交给卡片网格', async () => {
        mocks.getPixivMe.mockResolvedValue(me(10, 20))
        mocks.listMyPixivBookmarks.mockResolvedValue({
            items: [
                {
                    illustId: '123456',
                    title: '收藏作品',
                    userName: '画师',
                    userId: '42',
                    pageCount: 2,
                    thumbUrl: 'https://img/thumb',
                    tags: ['风景'],
                    translatedTags: ['landscape'],
                    isUgoira: false,
                    width: 1200,
                    height: 800,
                    xRestrict: 0,
                    bookmarked: true,
                },
            ],
            nextCursor: null,
        })
        const wrapper = mountPanel('bookmarks')
        try {
            await flushPromises()
            expect(mocks.listMyPixivBookmarks).toHaveBeenCalledWith({ restrict: 'public' })
            const grid = wrapper.findComponent({ name: 'PixivGridView' })
            expect(grid.exists()).toBe(true)
            expect(grid.props('items')).toHaveLength(1)
            expect(wrapper.find('.me__identity-name').text()).toBe('账号')
        } finally {
            wrapper.unmount()
        }
    })

    it('几百条关注数据只渲染一页，滚动条仍按完整总数计算', async () => {
        mocks.getPixivMe.mockResolvedValue(me(FOLLOW_TOTAL, 88))
        mocks.listPixivFollowing.mockResolvedValue(userPage(0, USER_PAGE))

        const wrapper = mountPanel('following')
        try {
            await flushPromises()

            // 首屏窗口只有一页，DOM 数量与总人数无关。
            expect(wrapper.findAll('.me__user')).toHaveLength(USER_PAGE)
            expect(wrapper.findAll('.me__user').length).toBeLessThan(FOLLOW_TOTAL)
            expect(mocks.listPixivFollowing).toHaveBeenCalledTimes(1)
            // 底部占位覆盖未加载的 360 人。
            expect(wrapper.find('.me__window').attributes('style')).toContain(
                `padding-bottom: ${String((FOLLOW_TOTAL - USER_PAGE) * USER_STRIDE)}px`,
            )
        } finally {
            wrapper.unmount()
        }
    })

    it('滚动进入未加载区时按 offset 补一页，且只请求一次', async () => {
        mocks.getPixivMe.mockResolvedValue(me(FOLLOW_TOTAL, 88))
        mocks.listPixivFollowing.mockImplementation((options: { cursor?: string } = {}) =>
            Promise.resolve(userPage(Number(options.cursor ?? 0), USER_PAGE)),
        )

        const wrapper = mountPanel('following')
        try {
            await flushPromises()

            const scroller = wrapper.find('.me__scroll').element as HTMLElement
            setViewportHeight(scroller, 600)
            scroller.scrollTop = 400 * USER_STRIDE
            scroller.dispatchEvent(new Event('scroll'))

            await vi.waitFor(() => {
                expect(mocks.listPixivFollowing).toHaveBeenCalledTimes(2)
            })
            // 目标下标 400 对齐到一页的 390。
            expect(mocks.listPixivFollowing).toHaveBeenLastCalledWith({
                cursor: '390',
                limit: USER_PAGE,
            })

            await flushPromises()
            expect(wrapper.find('.me__window').attributes('style')).toContain(
                `padding-top: ${String(390 * USER_STRIDE)}px`,
            )
            // 新窗口已覆盖可见区，不再重复请求。
            expect(mocks.listPixivFollowing).toHaveBeenCalledTimes(2)
        } finally {
            wrapper.unmount()
        }
    })

    it('切换页签后窗口与滚动位置都回到顶部', async () => {
        mocks.getPixivMe.mockResolvedValue(me(FOLLOW_TOTAL, 88))
        mocks.listPixivFollowing.mockImplementation((options: { cursor?: string } = {}) =>
            Promise.resolve(userPage(Number(options.cursor ?? 0), USER_PAGE)),
        )
        mocks.listPixivFollowers.mockResolvedValue(userPage(0, USER_PAGE))

        const wrapper = mountPanel('following')
        try {
            await flushPromises()

            const scroller = wrapper.find('.me__scroll').element as HTMLElement
            setViewportHeight(scroller, 600)
            scroller.scrollTop = 400 * USER_STRIDE
            scroller.dispatchEvent(new Event('scroll'))
            await vi.waitFor(() => {
                expect(mocks.listPixivFollowing).toHaveBeenCalledTimes(2)
            })
            await flushPromises()

            await wrapper.setProps({ initialTab: 'followers' })
            await flushPromises()

            expect(mocks.listPixivFollowers).toHaveBeenCalledTimes(1)
            const followersWindow = wrapper.find('.me__window').attributes('style') ?? ''
            expect(followersWindow).toContain('padding-top: 0px')
            expect(wrapper.find('.me__scroll').element.scrollTop).toBe(0)

            await wrapper.setProps({ initialTab: 'following' })
            await flushPromises()

            // 切回关注页同样从第一页窗口开始。
            const followingWindow = wrapper.find('.me__window').attributes('style') ?? ''
            expect(followingWindow).toContain('padding-top: 0px')
            expect(followingWindow).toContain(
                `padding-bottom: ${String((FOLLOW_TOTAL - USER_PAGE) * USER_STRIDE)}px`,
            )
            expect(wrapper.findAll('.me__user')).toHaveLength(USER_PAGE)
        } finally {
            wrapper.unmount()
        }
    })

    it('历史列表只渲染窗口内条目，滚动后移动窗口起点', async () => {
        mocks.getPixivMe.mockResolvedValue(me(FOLLOW_TOTAL, 88))
        mocks.readPixivHistory.mockReturnValue(historyEntries(300))

        const wrapper = mountPanel('history')
        try {
            await flushPromises()

            expect(wrapper.findAll('.me__user')).toHaveLength(HISTORY_PAGE)
            expect(wrapper.find('.me__window').attributes('style')).toContain(
                `padding-bottom: ${String((300 - HISTORY_PAGE) * USER_STRIDE)}px`,
            )

            const scroller = wrapper.find('.me__scroll').element as HTMLElement
            setViewportHeight(scroller, 600)
            scroller.scrollTop = 200 * USER_STRIDE
            scroller.dispatchEvent(new Event('scroll'))

            await vi.waitFor(() => {
                expect(wrapper.find('.me__window').attributes('style')).toContain(
                    `padding-top: ${String(180 * USER_STRIDE)}px`,
                )
            })
            // 历史已在内存里，移动窗口不需要再读存储。
            expect(mocks.readPixivHistory).toHaveBeenCalledTimes(1)
            expect(wrapper.findAll('.me__user')).toHaveLength(HISTORY_PAGE)
        } finally {
            wrapper.unmount()
        }
    })
})
