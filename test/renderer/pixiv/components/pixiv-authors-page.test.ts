// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { PixivAuthorPage, PixivAuthorSummary } from '../../../../src/renderer/contracts'
import { registerMessages, unregisterMessages } from '../../../../src/renderer/util/i18n'
import PixivAuthorsPage from '../../../../src/renderer/pixiv/components/PixivAuthorsPage.vue'
import { pixivMessages } from '../../../../src/renderer/pixiv/lib/messages'

const mocks = vi.hoisted(() => ({
    listPixivAuthors: vi.fn(),
    searchPixivUsers: vi.fn(),
}))

vi.mock('../../../../src/renderer/pixiv/api/pixiv', () => mocks)

/** 作者网格的行距：行高 224 + 间距 12。 */
const AUTHOR_STRIDE = 224 + 12

/**
 * 构造作者摘要。
 *
 * @param index 作者序号
 * @returns 作者摘要
 */
function author(index: number): PixivAuthorSummary {
    return {
        userId: String(100_000 + index),
        online: true,
        userName: `作者 ${String(index)}`,
        avatarUrl: null,
        avatarLocalUrl: null,
        works: 0,
        localPages: 0,
        assetCount: 0,
        coverThumbUrl: null,
        coverRemoteUrl: null,
        complete: true,
    }
}

/**
 * 构造作者分页。
 *
 * @param offset 页起点
 * @param count 本页条数
 * @param total 完整总数
 * @returns 作者分页
 */
function authorPage(offset: number, count: number, total: number): PixivAuthorPage {
    return {
        items: Array.from({ length: count }, (_item, index) => author(offset + index)),
        total,
        nextCursor: offset + count < total ? `cursor-${String(offset + count)}` : null,
    }
}

/**
 * 挂载作者页并替换子组件与滚动指令。
 *
 * @returns 挂载结果
 */
function mountPage() {
    return mount(PixivAuthorsPage, {
        props: { revision: 0, source: 'local' },
        global: {
            directives: { pxScrollbar: {} },
            stubs: {
                PxButton: true,
                PxEmpty: true,
                PxIcon: true,
                PxInput: true,
                PxStatePanel: true,
                PixivAvatar: true,
                PixivRemoteThumb: true,
            },
        },
    })
}

describe('Pixiv 作者页分页虚拟窗口', () => {
    beforeAll(() => {
        registerMessages('test-pixiv-authors', pixivMessages)
    })

    afterAll(() => {
        unregisterMessages('test-pixiv-authors')
    })

    afterEach(() => {
        mocks.listPixivAuthors.mockReset()
        mocks.searchPixivUsers.mockReset()
    })

    it('滚动条按完整总数计算，拖到中段时按 offset 替换窗口', async () => {
        mocks.listPixivAuthors.mockImplementation((options: { offset?: number } = {}) => {
            if (options.offset === undefined) {
                return Promise.resolve(authorPage(0, 60, 1000))
            }
            return Promise.resolve(authorPage(options.offset, 120, 1000))
        })

        const wrapper = mountPage()
        try {
            await flushPromises()

            const firstWindow = wrapper.find('.pixiv-authors__window')
            expect(firstWindow.exists()).toBe(true)
            // 总数 1000、已加载 60：底部占位对应剩余 940 条（列宽为 0 时按单列计算）。
            expect(firstWindow.attributes('style')).toContain(
                `padding-bottom: ${String(940 * AUTHOR_STRIDE)}px`,
            )

            const section = wrapper.find('.pixiv-authors').element as HTMLElement
            Object.defineProperty(section, 'clientHeight', { configurable: true, value: 600 })
            section.scrollTop = 500 * AUTHOR_STRIDE
            section.dispatchEvent(new Event('scroll'))

            await vi.waitFor(() => {
                expect(mocks.listPixivAuthors).toHaveBeenCalledTimes(2)
            })
            expect(mocks.listPixivAuthors).toHaveBeenLastCalledWith({
                offset: 480,
                limit: 120,
            })

            await flushPromises()
            // 新窗口起点 480，顶部占位 480 行，底部仍覆盖剩余 400 条。
            expect(wrapper.find('.pixiv-authors__window').attributes('style')).toContain(
                `padding-top: ${String(480 * AUTHOR_STRIDE)}px`,
            )
        } finally {
            wrapper.unmount()
        }
    })
})
