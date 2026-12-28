import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
    closeAllPixivCacheDatabases,
    openPixivCacheConnection,
} from '../../../../src/main/domain/pixiv/cache-db.ts'
import {
    flushProfileImageAccesses,
    putProfileImage,
    stopProfileImageAccessFlush,
    touchProfileImage,
} from '../../../../src/main/domain/pixiv/profile-pack.ts'

const dirs: string[] = []

afterEach(() => {
    stopProfileImageAccessFlush()
    closeAllPixivCacheDatabases()
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('资料图片访问延迟写', () => {
    it('touch 只写内存，flush 后批量更新 last_access', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'picturex-profile-access-'))
        dirs.push(dir)
        await putProfileImage({
            profileDir: dir,
            kind: 'avatar',
            key: 'avatar-key',
            data: Buffer.from('avatar'),
            width: 10,
            height: 10,
        })
        const db = openPixivCacheConnection(dir)
        db.prepare("UPDATE avatar SET last_access = 0 WHERE cache_key = 'avatar-key'").run()
        expect(touchProfileImage(dir, 'avatar', 'avatar-key')).toBe(true)
        const before = db
            .prepare("SELECT last_access FROM avatar WHERE cache_key = 'avatar-key'")
            .get() as { last_access: number }
        expect(before.last_access).toBe(0)
        expect(flushProfileImageAccesses()).toBe(1)
        const after = db
            .prepare("SELECT last_access FROM avatar WHERE cache_key = 'avatar-key'")
            .get() as { last_access: number }
        expect(after.last_access).toBeGreaterThan(0)
    })
})
