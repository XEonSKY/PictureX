import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AppDatabase } from '../../../../src/main/data/database/index.ts'
import { clearStorageCache, readStorageInfo } from '../../../../src/main/system/storage.ts'
import { closeAllThumbsDatabases } from '../../../../src/main/data/database/thumbs.ts'

const dirs: string[] = []

afterEach(() => {
    closeAllThumbsDatabases()
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('存储信息统计缓存', () => {
    it('并发请求共享扫描，TTL 内命中缓存，清缓存后重新统计', async () => {
        const dataDir = mkdtempSync(join(tmpdir(), 'picturex-storage-info-'))
        dirs.push(dataDir)
        const database = {} as AppDatabase
        const [first, second] = await Promise.all([
            readStorageInfo(database, dataDir),
            readStorageInfo(database, dataDir),
        ])
        expect(first).toEqual(second)
        expect(first.remoteBytes).toBe(0)

        const remoteDir = join(dataDir, 'cache', 'remote')
        mkdirSync(remoteDir, { recursive: true })
        writeFileSync(join(remoteDir, 'cover.webp'), Buffer.alloc(128))
        // TTL 内仍返回缓存值。
        expect((await readStorageInfo(database, dataDir)).remoteBytes).toBe(0)

        await clearStorageCache(database, dataDir, [])
        expect((await readStorageInfo(database, dataDir)).remoteBytes).toBe(128)
    })
})
