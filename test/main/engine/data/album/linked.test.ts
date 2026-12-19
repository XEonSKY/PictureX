import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { afterEach, describe, expect, it } from 'vitest'
import { openAppDatabase, type AppDatabase } from '../../../../../src/main/engine/data/database'
import {
    linkFolder,
    linkSingleFile,
    linkedStorageKey,
    unlinkMissingAssets,
    unlinkMissingAssetsAsync,
} from '../../../../../src/main/engine/data/album/linked.ts'

const albumId = '0a1b2c3d4e5f'
const deviceId = '7a3f91c2'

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
 * 建一个「关联文件夹」形态的临时环境。
 *
 * @param names 源目录中要创建的媒体文件名
 * @returns 数据库与源目录
 */
async function setup(names: readonly string[]): Promise<{ db: AppDatabase; root: string }> {
    workDir = mkdtempSync(join(tmpdir(), 'picturex-linked-'))
    const root = join(workDir, 'photos', 'trip')
    mkdirSync(root, { recursive: true })
    const jpeg = await sharp({
        create: { width: 40, height: 30, channels: 3, background: { r: 30, g: 90, b: 160 } },
    })
        .jpeg()
        .toBuffer()
    for (const name of names) {
        writeFileSync(join(root, name), jpeg)
    }
    const db = openAppDatabase(join(workDir, 'app.db'))
    database = db
    db.prepare(
        `INSERT INTO albums (id, root_path, name, format_version, revision, capabilities_json,
            status, last_opened_at, last_synced_at, kind)
         VALUES (?, ?, '关联', 2, 0, '{}', 'online', 1, 1, 'linked')`,
    ).run(albumId, root)
    return { db, root }
}

describe('关联相册', () => {
    it('只登记媒体文件，且不向源目录写任何东西', async () => {
        const { db, root } = await setup(['a.jpg', 'b.jpg', 'notes.txt'])
        const result = await linkFolder({ database: db, albumId, root, deviceId })
        expect(result.added).toBe(2)
        const rows = db
            .prepare('SELECT storage_key, width FROM assets WHERE album_id = ? ORDER BY seq')
            .all(albumId) as { storage_key: string; width: number }[]
        expect(rows.map((row) => row.storage_key)).toEqual(['a.jpg', 'b.jpg'])
        expect(rows[0]?.width).toBe(40)
        // 源目录里仍然只有用户自己的文件。
        expect(readdirSync(root).sort()).toEqual(['a.jpg', 'b.jpg', 'notes.txt'])
    })

    it('重复关联不会重复登记', async () => {
        const { db, root } = await setup(['a.jpg'])
        await linkFolder({ database: db, albumId, root, deviceId })
        const second = await linkFolder({ database: db, albumId, root, deviceId })
        expect(second).toEqual({ added: 0, skipped: 1, modified: 0 })
    })

    it('文件消失后解除关联', async () => {
        const { db, root } = await setup(['a.jpg', 'b.jpg'])
        await linkFolder({ database: db, albumId, root, deviceId })
        // 给消失的资产挂上关联行：硬删除必须一并清掉，否则会留下永久孤儿。
        for (const table of ['asset_tags', 'thumbs.thumb_index']) {
            const columns =
                table === 'asset_tags'
                    ? "(album_id, asset_seq, tag_id, created_at) VALUES (?, ?, 'tag-1', 1)"
                    : table === 'thumbs.thumb_index'
                      ? "(album_id, asset_seq, size, state, updated_at) VALUES (?, ?, 256, 'ready', 1)"
                      : "(album_id, asset_seq, hash, color, width, height, updated_at) VALUES (?, ?, 'h', '#fff', 1, 1, 1)"
            db.prepare(`INSERT INTO ${table} ${columns}`).run(albumId, 2)
        }
        rmSync(join(root, 'b.jpg'))
        expect(unlinkMissingAssets(db, albumId, root)).toEqual({ removed: 1, skipped: false })
        const rows = db
            .prepare('SELECT storage_key FROM assets WHERE album_id = ?')
            .all(albumId) as { storage_key: string }[]
        expect(rows.map((row) => row.storage_key)).toEqual(['a.jpg'])
        for (const table of ['asset_tags', 'thumbs.thumb_index']) {
            const left = db
                .prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE album_id = ? AND asset_seq = 2`)
                .get(albumId) as { c: number }
            expect(left.c).toBe(0)
        }
    })

    it('分块清理与同步清理结果一致并清掉关联行', async () => {
        const { db, root } = await setup(['a.jpg', 'b.jpg', 'c.jpg'])
        await linkFolder({ database: db, albumId, root, deviceId })
        rmSync(join(root, 'b.jpg'))

        expect(await unlinkMissingAssetsAsync(db, albumId, root)).toEqual({
            removed: 1,
            skipped: false,
        })
        const rows = db
            .prepare('SELECT storage_key FROM assets WHERE album_id = ? ORDER BY storage_key')
            .all(albumId) as { storage_key: string }[]
        expect(rows.map((row) => row.storage_key)).toEqual(['a.jpg', 'c.jpg'])
    })

    it('源目录为空时跳过清理，不清空资产', async () => {
        const { db, root } = await setup(['a.jpg', 'b.jpg'])
        await linkFolder({ database: db, albumId, root, deviceId })
        // 模拟网络盘仍挂载但内容读不到：目录在、条目没了。
        rmSync(join(root, 'a.jpg'))
        rmSync(join(root, 'b.jpg'))
        expect(unlinkMissingAssets(db, albumId, root)).toEqual({ removed: 0, skipped: true })
        const count = db
            .prepare('SELECT COUNT(*) AS c FROM assets WHERE album_id = ?')
            .get(albumId) as { c: number }
        expect(count.c).toBe(2)
    })

    it('待删比例过大时熔断，显式确认后才解除', async () => {
        const names = Array.from({ length: 12 }, (_, index) => `f${String(index)}.jpg`)
        const { db, root } = await setup(names)
        await linkFolder({ database: db, albumId, root, deviceId })
        // 12 条里删 10 条（83%）：超过比例阈值，自动清理必须放弃。
        for (const name of names.slice(0, 10)) {
            rmSync(join(root, name))
        }
        expect(unlinkMissingAssets(db, albumId, root)).toEqual({ removed: 0, skipped: true })
        const before = db
            .prepare('SELECT COUNT(*) AS c FROM assets WHERE album_id = ?')
            .get(albumId) as { c: number }
        expect(before.c).toBe(12)

        expect(unlinkMissingAssets(db, albumId, root, { force: true })).toEqual({
            removed: 10,
            skipped: false,
        })
    })

    it('源目录整目录不可读时跳过清理', async () => {
        const { db, root } = await setup(['a.jpg', 'b.jpg'])
        await linkFolder({ database: db, albumId, root, deviceId })
        rmSync(root, { recursive: true, force: true })
        expect(unlinkMissingAssets(db, albumId, root)).toEqual({ removed: 0, skipped: true })
        const count = db
            .prepare('SELECT COUNT(*) AS c FROM assets WHERE album_id = ?')
            .get(albumId) as { c: number }
        expect(count.c).toBe(2)
    })

    it('单个文件按相对路径登记，重复打开复用同一条记录', async () => {
        const { db, root } = await setup(['single.jpg'])
        const filePath = join(root, 'single.jpg')
        const first = await linkSingleFile({ database: db, albumId, root, deviceId, filePath })
        expect(first.created).toBe(true)
        const again = await linkSingleFile({ database: db, albumId, root, deviceId, filePath })
        expect(again).toEqual({ seq: first.seq, created: false })
    })

    it('根目录之外的单个文件被拒绝登记', async () => {
        const { db, root } = await setup(['single.jpg'])
        const outside = join(workDir as string, 'outside.jpg')
        writeFileSync(outside, Buffer.from('not-an-image'))
        await expect(
            linkSingleFile({ database: db, albumId, root, deviceId, filePath: outside }),
        ).rejects.toThrow('文件不在相册目录内')
        const count = db
            .prepare('SELECT COUNT(*) AS c FROM assets WHERE album_id = ?')
            .get(albumId) as { c: number }
        expect(count.c).toBe(0)
    })

    it('存储键统一使用正斜杠', () => {
        expect(linkedStorageKey('sub/dir/a.jpg')).toBe('sub/dir/a.jpg')
    })
})
