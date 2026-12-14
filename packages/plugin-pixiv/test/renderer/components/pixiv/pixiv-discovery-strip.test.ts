// @vitest-environment happy-dom
/**
 * 首页发现条：特辑点击优先应用内文章层，失败回退系统浏览器，Web 宿主直接外链。
 */
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import type { PixivSpotlightArticle } from '@picturex/contracts'
import PixivDiscoveryStrip from '../../../../src/renderer/components/pixiv/PixivDiscoveryStrip.vue'
import {
    getPixivSpotlightArticle,
    listPixivRecommendedUsers,
    listPixivSpotlight,
} from '../../../../src/renderer/api/pixiv'

vi.mock('../../../../src/renderer/api/pixiv', () => ({
    getPixivSpotlightArticle: vi.fn(),
    listPixivRecommendedUsers: vi.fn(),
    listPixivSpotlight: vi.fn(),
}))

vi.mock('@picturex/renderer/lib/i18n', () => ({
    t: (key: string) => key,
}))

vi.mock('@picturex/renderer/lib/notify', () => ({
    notifyError: vi.fn(),
    notifyInfo: vi.fn(),
}))

/** 合法的特辑条目。 */
const SPOTLIGHT = {
    id: '1',
    title: '夏日特辑',
    thumbnail: null,
    articleUrl: 'https://www.pixiv.net/spotlight/1',
    publishDate: '2026-07-01',
}

/** 解析后的最小文章。 */
const ARTICLE: PixivSpotlightArticle = {
    url: 'https://www.pixiv.net/spotlight/1',
    title: '夏日特辑',
    blocks: [
        { type: 'heading', text: '夏日特辑', level: 2 },
        { type: 'paragraph', text: '正文第一段' },
        { type: 'image', url: 'https://i.pximg.net/a.jpg', alt: '', width: 800, height: 450 },
        { type: 'link', text: '相关特辑', url: 'https://www.pixiv.net/spotlight/2' },
    ],
}

/** 当前挂载实例。 */
let wrapper: ReturnType<typeof mount> | null = null

/** 浏览器打开调用。 */
const openExternal = vi.fn(async () => {})

/**
 * 写入渲染层宿主 API。
 *
 * @param platform 宿主平台
 * @returns 无
 */
function installHost(platform: string): void {
    Object.defineProperty(window, 'picturex', {
        configurable: true,
        value: {
            platform,
            app: { openExternal },
        },
    })
}

/**
 * 挂载发现条并等待首次请求完成。
 *
 * @returns 挂载实例
 */
async function mountStrip(): Promise<ReturnType<typeof mount>> {
    wrapper = mount(PixivDiscoveryStrip, {
        attachTo: document.body,
        props: { enabled: true },
        global: {
            directives: { pxScrollbar: {} },
            stubs: {
                PixivRemoteThumb: true,
                PixivAvatar: true,
                PxIcon: true,
                PxButton: true,
                PxIconButton: true,
            },
        },
    })
    await flushPromises()
    return wrapper
}

beforeEach(() => {
    vi.mocked(listPixivSpotlight).mockResolvedValue({ items: [SPOTLIGHT], nextCursor: null })
    vi.mocked(listPixivRecommendedUsers).mockResolvedValue({ items: [], nextCursor: null })
    vi.mocked(getPixivSpotlightArticle).mockResolvedValue(ARTICLE)
    openExternal.mockClear()
    installHost('desktop')
})

afterEach(() => {
    wrapper?.unmount()
    wrapper = null
    document.body.innerHTML = ''
    vi.clearAllMocks()
})

describe('PixivDiscoveryStrip 特辑打开', () => {
    it('桌面端点击成功时在应用内展示文章层，不打开浏览器', async () => {
        const view = await mountStrip()
        await view.findAll('.discovery__spotlight')[0]?.trigger('click')
        await flushPromises()

        expect(getPixivSpotlightArticle).toHaveBeenCalledWith('https://www.pixiv.net/spotlight/1')
        expect(openExternal).not.toHaveBeenCalled()
        expect(view.find('.spotlight-article').exists()).toBe(true)
        expect(view.text()).toContain('正文第一段')
    })

    it('文章层可用 Esc 关闭', async () => {
        const view = await mountStrip()
        await view.findAll('.discovery__spotlight')[0]?.trigger('click')
        await flushPromises()
        expect(view.find('.spotlight-article').exists()).toBe(true)

        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
        await nextTick()
        expect(view.find('.spotlight-article').exists()).toBe(false)
    })

    it('解析失败时回退系统浏览器', async () => {
        vi.mocked(getPixivSpotlightArticle).mockRejectedValue(new Error('parse failed'))
        const view = await mountStrip()
        await view.findAll('.discovery__spotlight')[0]?.trigger('click')
        await flushPromises()

        expect(openExternal).toHaveBeenCalledWith('https://www.pixiv.net/spotlight/1')
        expect(view.find('.spotlight-article').exists()).toBe(false)
    })

    it('Web 宿主直接打开浏览器，不请求文章解析', async () => {
        installHost('web')
        const view = await mountStrip()
        await view.findAll('.discovery__spotlight')[0]?.trigger('click')
        await flushPromises()

        expect(openExternal).toHaveBeenCalledWith('https://www.pixiv.net/spotlight/1')
        expect(getPixivSpotlightArticle).not.toHaveBeenCalled()
        expect(view.find('.spotlight-article').exists()).toBe(false)
    })
})
