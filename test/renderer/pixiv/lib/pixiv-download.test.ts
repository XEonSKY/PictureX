// @vitest-environment happy-dom
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Settings } from '../../../../src/renderer/contracts'
import { registerMessages, unregisterMessages } from '../../../../src/renderer/util/i18n'
import { pixivMessages } from '../../../../src/renderer/pixiv/lib/messages'
import { usePixivDownload } from '../../../../src/renderer/pixiv/lib/pixiv-view/use-pixiv-download'
import { defaultSettings } from '../../../../src/renderer/contracts'

const mocks = vi.hoisted(() => ({
    downloadPixivWorks: vi.fn(),
    getSettings: vi.fn(),
}))

vi.mock('../../../../src/renderer/pixiv/api/pixiv', () => ({
    downloadPixivWorks: mocks.downloadPixivWorks,
}))

vi.mock('../../../../src/renderer/util/api/settings', () => ({
    getSettings: mocks.getSettings,
}))

/** 按需覆盖字段的完整设置。 */
function settingsWith(patch: Partial<Settings>): Settings {
    return { ...defaultSettings, ...patch }
}

/** 安装桌面桥接替身，返回目录选择器。 */
function installBridge(): ReturnType<typeof vi.fn> {
    const pickDirectory = vi.fn()
    Object.defineProperty(window, 'picturex', {
        configurable: true,
        writable: true,
        value: { platform: 'win32', app: { pickDirectory } },
    })
    return pickDirectory
}

describe('Pixiv 下载控制器', () => {
    beforeAll(() => {
        registerMessages('test-pixiv-download', pixivMessages)
    })

    afterAll(() => {
        unregisterMessages('test-pixiv-download')
    })

    beforeEach(() => {
        mocks.downloadPixivWorks.mockResolvedValue({ taskId: 'task-1' })
        mocks.getSettings.mockResolvedValue(settingsWith({}))
    })

    afterEach(() => {
        Reflect.deleteProperty(window, 'picturex')
        vi.clearAllMocks()
    })

    it('ask 模式弹出目录选择器并以所选文件夹为目标', async () => {
        const pickDirectory = installBridge()
        pickDirectory.mockResolvedValue('D:\\Pixiv')
        const notice: string[] = []
        const { downloadIllusts } = usePixivDownload({
            configured: () => true,
            setNotice: (text) => notice.push(text),
        })
        await downloadIllusts(['123456'])
        expect(pickDirectory).toHaveBeenCalledTimes(1)
        expect(mocks.downloadPixivWorks).toHaveBeenCalledWith({
            illustIds: ['123456'],
            target: { kind: 'folder', dir: 'D:\\Pixiv' },
            ugoiraToGif: true,
            bookmarkAfter: false,
        })
        expect(notice).toHaveLength(1)
    })

    it('ask 模式取消选择时不创建任务也不提示', async () => {
        const pickDirectory = installBridge()
        pickDirectory.mockResolvedValue(null)
        const notice: string[] = []
        const { downloadIllusts } = usePixivDownload({
            configured: () => true,
            setNotice: (text) => notice.push(text),
        })
        await downloadIllusts(['123456'])
        expect(mocks.downloadPixivWorks).not.toHaveBeenCalled()
        expect(notice).toHaveLength(0)
    })

    it('folder 模式直接使用默认下载文件夹', async () => {
        installBridge()
        mocks.getSettings.mockResolvedValue(
            settingsWith({
                pixivDownloadTargetMode: 'folder',
                pixivDownloadDir: 'E:\\Saved',
                pixivUgoiraToGif: false,
                pixivAutoBookmarkAfterDownload: true,
            }),
        )
        const { downloadIllusts } = usePixivDownload({
            configured: () => true,
            setNotice: () => undefined,
        })
        await downloadIllusts(['123456'])
        expect(mocks.downloadPixivWorks).toHaveBeenCalledWith({
            illustIds: ['123456'],
            target: { kind: 'folder', dir: 'E:\\Saved' },
            ugoiraToGif: false,
            bookmarkAfter: true,
        })
    })

    it('album 模式写入默认相册；未选择相册时给出提示', async () => {
        installBridge()
        mocks.getSettings.mockResolvedValue(
            settingsWith({ pixivDownloadTargetMode: 'album', pixivDownloadAlbumId: 7 }),
        )
        const notice: string[] = []
        const { downloadIllusts } = usePixivDownload({
            configured: () => true,
            setNotice: (text) => notice.push(text),
        })
        await downloadIllusts(['123456'])
        expect(mocks.downloadPixivWorks).toHaveBeenCalledWith({
            illustIds: ['123456'],
            target: { kind: 'album', albumId: 7 },
            ugoiraToGif: true,
            bookmarkAfter: false,
        })

        mocks.downloadPixivWorks.mockClear()
        mocks.getSettings.mockResolvedValue(
            settingsWith({ pixivDownloadTargetMode: 'album', pixivDownloadAlbumId: null }),
        )
        await downloadIllusts(['123456'])
        expect(mocks.downloadPixivWorks).not.toHaveBeenCalled()
        expect(notice.at(-1)).toBe('还没有选择默认下载相册，请先在设置中选择')
    })

    it('未登录时提示登录且不请求下载', async () => {
        const pickDirectory = installBridge()
        const notice: string[] = []
        const { downloadIllusts } = usePixivDownload({
            configured: () => false,
            setNotice: (text) => notice.push(text),
        })
        await downloadIllusts(['123456'])
        expect(pickDirectory).not.toHaveBeenCalled()
        expect(mocks.downloadPixivWorks).not.toHaveBeenCalled()
        expect(notice).toEqual(['登录 Pixiv 后才能下载作品'])
    })

    it('作品数超过单次上限时按 200 分批创建任务', async () => {
        installBridge()
        mocks.getSettings.mockResolvedValue(
            settingsWith({ pixivDownloadTargetMode: 'folder', pixivDownloadDir: 'E:\\Saved' }),
        )
        const ids = Array.from({ length: 205 }, (_, index) => String(100000 + index))
        const { downloadIllusts } = usePixivDownload({
            configured: () => true,
            setNotice: () => undefined,
        })
        await downloadIllusts(ids)
        expect(mocks.downloadPixivWorks).toHaveBeenCalledTimes(2)
        const calls = mocks.downloadPixivWorks.mock.calls as { illustIds?: string[] }[][]
        expect(calls[0]?.[0]?.illustIds).toHaveLength(200)
        expect(calls[1]?.[0]?.illustIds).toHaveLength(5)
    })
})
