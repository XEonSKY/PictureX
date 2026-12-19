import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
    openAppDatabase,
    type AppDatabase,
} from '../../../../../../src/main/engine/data/database/index.ts'

/** 统计 statSync 调用次数，用于验证负缓存确实跳过了磁盘探测。 */
const statCalls = { count: 0 }

vi.mock('node:fs', async () => {
    const actual = await vi.importActual<typeof import('node:fs')>('node:fs')
    return {
        ...actual,
        statSync: (...args: Parameters<typeof actual.statSync>) => {
            statCalls.count += 1
            return actual.statSync(...args)
        },
    }
})

const albumId = '0a1b2c3d4e5f'

let workDir: string | undefined
let database: AppDatabase | undefined

afterEach(() => {
    database?.close()
    database = undefined
    if (workDir) {
        rmSync(workDir, { recursive: true, force: true })
        workDir = undefined
    }
    statCalls.count = 0
})

/**
 * 建库并插入一条相册，但不生成任何 thumb pack。
 *
 * @returns 数据目录
 */
function setup(): string {
    const dir = mkdtempSync(join(tmpdir(), 'picturex-thumb-read-'))
    workDir = dir
    database = openAppDatabase(join(dir, 'app.db'))
    database
        .prepare(
            `INSERT INTO albums (id, root_path, name, format_version, revision, capabilities_json,
                status, last_opened_at, last_synced_at)
             VALUES (?, '', '缩略图', 2, 0, '{}', 'online', 1, 1)`,
        )
        .run(albumId)
    return dir
}

describe('resolveThumbForProtocol 负缓存', () => {
    it('连续两条缺失请求只做一轮磁盘探测', async () => {
        const dir = setup()
        const { resolveThumbForProtocol } =
            await import('../../../../../../src/main/engine/data/media/thumbs/read.ts')
        const db = database as AppDatabase
        const cacheRoot = join(dir, 'cache')

        expect(await resolveThumbForProtocol(db, cacheRoot, albumId, 1, 256)).toBeNull()
        const firstCalls = statCalls.count
        expect(firstCalls).toBeGreaterThan(0)

        // 5 秒窗口内再次查询应直接命中负缓存，不再 stat。
        expect(await resolveThumbForProtocol(db, cacheRoot, albumId, 1, 256)).toBeNull()
        expect(statCalls.count).toBe(firstCalls)
    })

    it('同进程内复用 pack 健康结果，失效后才重新探测', async () => {
        const dir = setup()
        const { resolveThumbForProtocol } =
            await import('../../../../../../src/main/engine/data/media/thumbs/read.ts')
        const { invalidateThumbPackHealth } =
            await import('../../../../../../src/main/engine/data/media/thumbs/integrity.ts')
        const db = database as AppDatabase
        const cacheRoot = join(dir, 'cache')

        expect(await resolveThumbForProtocol(db, cacheRoot, albumId, 1, 256)).toBeNull()
        const afterFirst = statCalls.count
        expect(await resolveThumbForProtocol(db, cacheRoot, albumId, 1, 4096)).toBeNull()

        // pack 健康结果在 TTL 内共享：换档位不会再触发一轮磁盘探测。
        expect(statCalls.count).toBe(afterFirst)

        invalidateThumbPackHealth(cacheRoot)
        // 换一个资产序号，绕开「该资产该档位缺失」的负缓存，只验证 pack 健康重新探测。
        expect(await resolveThumbForProtocol(db, cacheRoot, albumId, 2, 4096)).toBeNull()
        expect(statCalls.count).toBeGreaterThan(afterFirst)
    })
})
