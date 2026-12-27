import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

describe('Pixiv 在线结果缓存', () => {
    const dirs: string[] = []
    afterEach(async () => {
        const cacheDb = await import('../../../../src/main/domain/pixiv/cache-db.ts')
        cacheDb.closeAllPixivCacheDatabases()
        vi.resetModules()
        for (const dir of dirs.splice(0)) {
            rmSync(dir, { recursive: true, force: true })
        }
    })

    it('重启模块后仍能从磁盘命中每日缓存', async () => {
        const dataDir = mkdtempSync(join(tmpdir(), 'picturex-pixiv-online-cache-'))
        dirs.push(dataDir)
        vi.resetModules()
        const first = await import('../../../../src/main/domain/pixiv/online-cache.ts')
        first.configurePixivOnlineCache(dataDir)
        let loads = 0
        const load = async (): Promise<{ items: string[] }> => {
            loads += 1
            return { items: ['a'] }
        }
        await first.cachedPixivOnline('home', load, { daily: true })
        expect(loads).toBe(1)
        // 模拟进程重启：模块状态清空，只保留磁盘上的缓存库。
        vi.resetModules()
        const restarted = await import('../../../../src/main/domain/pixiv/online-cache.ts')
        restarted.configurePixivOnlineCache(dataDir)
        const value = await restarted.cachedPixivOnline('home', load, { daily: true })
        expect(value).toEqual({ items: ['a'] })
        expect(loads).toBe(1)
        // 退出登录等显式清空后必须重新回源。
        restarted.clearPixivOnlineCache()
        vi.resetModules()
        const cleared = await import('../../../../src/main/domain/pixiv/online-cache.ts')
        cleared.configurePixivOnlineCache(dataDir)
        await cleared.cachedPixivOnline('home', load, { daily: true })
        expect(loads).toBe(2)
    })
})
