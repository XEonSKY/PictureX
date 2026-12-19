import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
    openAppDatabase,
    type AppDatabase,
} from '../../../../../../src/main/engine/data/database/index.ts'
import { thumbPackPath } from '../../../../../../src/main/engine/data/media/thumbs/paths.ts'
import { compactThumbPack } from '../../../../../../src/main/engine/data/media/thumbs/gc.ts'
import { appendThumbs } from '../../../../../../src/main/engine/data/media/thumbs/pack.ts'

/** 控制下一次 unlinkSync 是否抛 ENOENT，模拟检查与删除之间的竞态。 */
const fsState = { failUnlink: false }

vi.mock('node:fs', async () => {
    const actual = await vi.importActual<typeof import('node:fs')>('node:fs')
    return {
        ...actual,
        unlinkSync: (path: string) => {
            if (fsState.failUnlink) {
                const error = new Error('ENOENT: 文件已被外部清理') as NodeJS.ErrnoException
                error.code = 'ENOENT'
                throw error
            }
            return actual.unlinkSync(path)
        },
    }
})

/** 测试相册 ID。 */
const albumId = '0a1b2c3d4e5f'

let workDir: string | undefined
let database: AppDatabase | undefined

afterEach(() => {
    fsState.failUnlink = false
    database?.close()
    database = undefined
    if (workDir) {
        rmSync(workDir, { recursive: true, force: true })
        workDir = undefined
    }
})

/**
 * 建立一份 pack 与一行 pending 索引（没有任何 ready 行）。
 *
 * @returns 缓存根目录
 */
async function setup(): Promise<string> {
    workDir = mkdtempSync(join(tmpdir(), 'picturex-gc-missing-'))
    const cacheRoot = join(workDir, 'data', 'cache')
    database = openAppDatabase(join(workDir, 'app.db'))
    database
        .prepare(
            `INSERT INTO albums (id, root_path, name, format_version, revision,
                capabilities_json, status, last_opened_at, last_synced_at)
             VALUES (?, '', '回收竞态', 2, 0, '{}', 'online', 1, 1)`,
        )
        .run(albumId)

    const path = thumbPackPath(cacheRoot, 256)
    mkdirSync(dirname(path), { recursive: true })
    const entries = await appendThumbs(path, [Buffer.from('thumb-a'), Buffer.from('thumb-b')])
    database
        .prepare(
            `INSERT INTO thumbs.thumb_index (album_id, asset_seq, size, pack_id, offset, length, crc32,
                fingerprint, state, bytes, last_access, updated_at)
             VALUES (?, 1, 256, 'pack-256.pack', ?, ?, ?, 'fp', 'pending', ?, 0, 1)`,
        )
        .run(albumId, entries[0]!.offset, entries[0]!.length, entries[0]!.crc32, entries[0]!.length)
    return cacheRoot
}

describe('compactThumbPack 删除竞态', () => {
    it('索引全被清空时不删 pack，避免一次索引重置就永久丢光缩略图', async () => {
        const cacheRoot = await setup()
        const db = database as AppDatabase

        const result = await compactThumbPack(db, cacheRoot, 256)
        // 没有 ready 行只说明索引要重建，不代表文件可以丢。
        expect(result.removed).toBe(0)
        expect(result.bytes).toBe(0)
        expect(existsSync(thumbPackPath(cacheRoot, 256))).toBe(true)
    })

    it('缓存目录被清空后回收仍然成功', async () => {
        const cacheRoot = await setup()
        const db = database as AppDatabase
        rmSync(join(workDir as string, 'data'), { recursive: true, force: true })

        await expect(compactThumbPack(db, cacheRoot, 256)).resolves.toBeDefined()
        expect((await compactThumbPack(db, cacheRoot, 256)).removed).toBe(0)
    })
})
