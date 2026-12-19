import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as packModule from '../../../../../../src/main/engine/data/media/thumbs/pack.ts'
import {
    openAppDatabase,
    type AppDatabase,
} from '../../../../../../src/main/engine/data/database/index.ts'
import { thumbPackPath } from '../../../../../../src/main/engine/data/media/thumbs/cache.ts'
import { compactThumbPack } from '../../../../../../src/main/engine/data/media/thumbs/gc.ts'
import {
    appendThumbs,
    thumbPackMagic,
} from '../../../../../../src/main/engine/data/media/thumbs/pack.ts'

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
})

/**
 * 建立一个档位 pack 与三行索引，其中一行标记为 pending 作为死条目。
 *
 * @returns 数据目录与写入的条目序
 */
async function setup(): Promise<{ root: string; sizes: number }> {
    workDir = mkdtempSync(join(tmpdir(), 'picturex-gc-'))
    const root = join(workDir, 'data')
    const db = openAppDatabase(join(workDir, 'app.db'))
    database = db
    db.prepare(
        `INSERT INTO albums (id, root_path, name, format_version, revision, capabilities_json,
            status, last_opened_at, last_synced_at)
         VALUES (?, ?, '回收', 2, 0, '{}', 'online', 1, 1)`,
    ).run(albumId, join(workDir, 'album'))

    const cacheRoot = join(root, 'cache')
    const path = thumbPackPath(cacheRoot, 256)
    mkdirSync(dirname(path), { recursive: true })
    const entries = await appendThumbs(path, [
        Buffer.from('thumb-alive-1'),
        Buffer.from('thumb-dead'),
        Buffer.from('thumb-alive-2'),
    ])

    const insert = db.prepare(
        `INSERT INTO thumbs.thumb_index (album_id, asset_seq, size, pack_id, offset, length, crc32,
            fingerprint, state, bytes, last_access, updated_at, error)
         VALUES (?, ?, 256, 'pack-256.pack', ?, ?, ?, ?, ?, ?, 0, 1, NULL)`,
    )
    const rows: ['ready' | 'pending', string, number][] = [
        ['ready', 'a', 1],
        ['pending', 'b', 2],
        ['ready', 'c', 3],
    ]
    rows.forEach(([state, fingerprint, seq], index) => {
        const entry = entries[index]!
        insert.run(
            albumId,
            seq,
            entry.offset,
            entry.length,
            entry.crc32,
            fingerprint,
            state,
            entry.length,
        )
    })

    return { root, sizes: entries.length }
}

describe('compactThumbPack', () => {
    it('正常路径结束后存活行全部 ready 且偏移与重写结果一致', async () => {
        const { root } = await setup()
        const db = database as AppDatabase

        const result = await compactThumbPack(db, join(root, 'cache'), 256)

        expect(result.removed).toBe(1)
        const rows = db
            .prepare(
                'SELECT asset_seq, offset, length, state FROM thumbs.thumb_index WHERE size = 256 ORDER BY asset_seq',
            )
            .all() as { asset_seq: number; offset: number; length: number; state: string }[]
        // 死条目（seq=2）本就处于 pending，压缩后仍是 pending；存活行必须回到 ready。
        expect(rows.map((row) => row.state)).toEqual(['ready', 'pending', 'ready'])
        // 重写后的 pack 只含魔数与数据区，首条紧接魔数，末条紧随其后。
        expect(rows[0]?.offset).toBe(thumbPackMagic.length)
        expect(rows[2]?.offset).toBe(thumbPackMagic.length + (rows[0]?.length ?? 0))
    })

    it('重写阶段抛错时该档全部行停留在 pending，读取方会触发重建', async () => {
        const { root } = await setup()
        const db = database as AppDatabase
        // 删除一行索引以进入重写分支，并让重写在阶段一之后抛错，
        // 以此断言「崩溃时该档全部索引停留在 pending」这一安全中间态。
        db.prepare('DELETE FROM thumbs.thumb_index WHERE size = 256 AND asset_seq = 3').run()
        const spy = vi.spyOn(packModule, 'rewriteThumbPack').mockImplementation(async () => {
            throw new Error('模拟重写崩溃')
        })

        try {
            await expect(compactThumbPack(db, join(root, 'cache'), 256)).rejects.toThrow(
                '模拟重写崩溃',
            )
        } finally {
            spy.mockRestore()
        }

        const rows = db.prepare('SELECT state FROM thumbs.thumb_index WHERE size = 256').all() as {
            state: string
        }[]
        expect(rows).toHaveLength(2)
        expect(rows.every((row) => row.state === 'pending')).toBe(true)
    })
})
