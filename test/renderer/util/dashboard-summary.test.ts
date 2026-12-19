import { beforeEach, describe, expect, it, vi } from 'vitest'
import { listAlbums } from '../../../src/renderer/util/api/albums'
import { listLibraryAssets } from '../../../src/renderer/util/api/assets'
import { listSystemMessages } from '../../../src/renderer/util/api/messages'
import { getStorageInfo } from '../../../src/renderer/util/api/system'
import { listGlobalTags } from '../../../src/renderer/util/api/tags'
import { getSystemInfo, listTasks } from '../../../src/renderer/util/engine'

vi.mock('../../../src/renderer/util/api/albums', () => ({ listAlbums: vi.fn() }))
vi.mock('../../../src/renderer/util/api/assets', () => ({ listLibraryAssets: vi.fn() }))
vi.mock('../../../src/renderer/util/api/messages', () => ({ listSystemMessages: vi.fn() }))
vi.mock('../../../src/renderer/util/api/system', () => ({
    getStorageInfo: vi.fn(),
    warmThumbnails: vi.fn(),
}))
vi.mock('../../../src/renderer/util/api/tags', () => ({ listGlobalTags: vi.fn() }))
vi.mock('../../../src/renderer/util/engine', () => ({ getSystemInfo: vi.fn(), listTasks: vi.fn() }))
vi.mock('../../../src/renderer/pixiv/module', () => ({
    pixivDashboardStats: { value: [] },
}))

/**
 * 每次用全新的模块实例，避免首页汇总资源在用例之间复用缓存。
 */
async function loadSummary(): Promise<
    ReturnType<typeof import('../../../src/renderer/util/dashboard-summary').useDashboardSummary>
> {
    vi.resetModules()
    const module = await import('../../../src/renderer/util/dashboard-summary')
    return module.useDashboardSummary()
}

describe('首页汇总', () => {
    beforeEach(() => {
        vi.mocked(listAlbums).mockReset()
        vi.mocked(listLibraryAssets).mockReset()
        vi.mocked(listSystemMessages).mockReset()
        vi.mocked(getStorageInfo).mockReset()
        vi.mocked(listGlobalTags).mockReset()
        vi.mocked(getSystemInfo).mockReset()
        vi.mocked(listTasks).mockReset()
    })

    it('汇总各项数据并给出统计数字', async () => {
        vi.mocked(listAlbums).mockResolvedValue({
            total: 7,
            items: [{ id: 'a1' }, { id: 'a2' }],
        } as never)
        vi.mocked(listLibraryAssets).mockResolvedValue({
            total: 12,
            items: [{ seq: 1 }],
        } as never)
        vi.mocked(listTasks).mockResolvedValue({
            items: [{ status: 'running' }, { status: 'pending' }, { status: 'completed' }],
        } as never)
        vi.mocked(listSystemMessages).mockResolvedValue({
            unread: 3,
            items: [{ id: 'm1' }],
        } as never)
        vi.mocked(getSystemInfo).mockResolvedValue({ version: '0.2.0' } as never)
        vi.mocked(getStorageInfo).mockResolvedValue({ total: 100 } as never)
        vi.mocked(listGlobalTags).mockResolvedValue({ items: [{ name: 'a' }] } as never)

        const summary = await loadSummary()
        await summary.summary.ensure({ force: true })

        expect(summary.stats.value).toEqual({ albums: 7, library: 12, tasks: 2 })
        expect(summary.version.value).toBe('0.2.0')
        expect(summary.recentMessages.value).toHaveLength(1)
        expect(summary.error.value).toBeNull()
    })

    it('单项失败时置 partial 并给出提示文案', async () => {
        vi.mocked(listAlbums).mockRejectedValue(new Error('相册列表失败'))
        vi.mocked(listLibraryAssets).mockResolvedValue({ total: 1, items: [] } as never)
        vi.mocked(listTasks).mockResolvedValue({ items: [] } as never)
        vi.mocked(listSystemMessages).mockResolvedValue({ unread: 0, items: [] } as never)
        vi.mocked(getSystemInfo).mockResolvedValue({ version: '0.2.0' } as never)
        vi.mocked(getStorageInfo).mockResolvedValue(null as never)
        vi.mocked(listGlobalTags).mockResolvedValue({ items: [] } as never)

        const summary = await loadSummary()
        await summary.summary.ensure({ force: true })

        expect(summary.error.value).toBeTruthy()
        expect(summary.stats.value.albums).toBe(0)
    })
})
