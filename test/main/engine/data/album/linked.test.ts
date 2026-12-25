import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { afterEach, describe, expect, it } from 'vitest'
import { openAppDatabase, type AppDatabase } from '../../../../../src/main/data/database'
import { resolveFfmpegPath } from '../../../../../src/main/data/media/ffmpeg.ts'
import {
    linkFolder,
    linkSingleFile,
    linkedStorageKey,
    unlinkMissingAssets,
    unlinkMissingAssetsAsync,
} from '../../../../../src/main/data/album/linked.ts'

const albumId = '0a1b2c3d4e5f'
const deviceId = '7a3f91c2'

/**
 * 探测本机 ffmpeg 是否可执行。
 *
 * @returns 可执行时返回 true
 */
function ffmpegAvailable(): boolean {
    try {
        return (
            spawnSync(resolveFfmpegPath(), ['-version'], { windowsHide: true, stdio: 'ignore' })
                .status === 0
        )
    } catch {
        return false
    }
}

/** 本机是否有可用的 ffmpeg；没有时跳过依赖真实二进制的视频探测用例。 */
const hasFfmpeg = ffmpegAvailable()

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
        expect(unlinkMissingAssets(db, albumId, root)).toEqual({
            removed: 0,
            skipped: true,
            reason: 'empty',
        })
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
        expect(unlinkMissingAssets(db, albumId, root)).toEqual({
            removed: 0,
            skipped: true,
            reason: 'ratio',
        })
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
        expect(unlinkMissingAssets(db, albumId, root)).toEqual({
            removed: 0,
            skipped: true,
            reason: 'unreadable',
        })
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

    it.skipIf(!hasFfmpeg)(
        '视频关联时通过 ffprobe 探测真实尺寸而不是落到 1×1 占位',
        async () => {
            const { db, root } = await setup([])
            const created = spawnSync(
                resolveFfmpegPath(),
                [
                    '-hide_banner',
                    '-nostdin',
                    '-y',
                    '-f',
                    'lavfi',
                    '-i',
                    'testsrc=size=96x64:rate=10:duration=1',
                    '-pix_fmt',
                    'yuv420p',
                    join(root, 'clip.mp4'),
                ],
                { windowsHide: true, stdio: 'ignore' },
            )
            expect(created.status).toBe(0)

            const result = await linkFolder({ database: db, albumId, root, deviceId })

            expect(result.added).toBe(1)
            const row = db
                .prepare('SELECT width, height, kind FROM assets WHERE album_id = ?')
                .get(albumId) as { width: number; height: number; kind: string }
            expect(row).toEqual({ width: 96, height: 64, kind: 'video' })
        },
        30_000,
    )

    it('越界存储键不按根外文件判定存在，按缺失解除关联', async () => {
        const { db, root } = await setup(['a.jpg'])
        // 根外的同名文件真实存在：旧实现直接 resolve 会把它当成相册内文件。
        writeFileSync(join(root, '..', 'outside.jpg'), Buffer.from('outside'))
        const insert = db.prepare(
            `INSERT INTO assets (album_id, seq, seq_hex, origin_device, global_id, storage_key,
                filename, ext, mime, kind, size, added_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        const addRow = (seq: number, seqHex: string, storageKey: string, name: string): void => {
            insert.run(
                albumId,
                seq,
                seqHex,
                deviceId,
                `${deviceId}-${albumId}-${seqHex}`,
                storageKey,
                name,
                'jpg',
                'image/jpeg',
                'image',
                7,
                1000,
            )
        }
        addRow(1, '00000001', 'a.jpg', 'a.jpg')
        const addEscapeRow = (): void => {
            addRow(30, '0000001e', '../outside.jpg', 'outside.jpg')
        }
        addEscapeRow()
        expect(unlinkMissingAssets(db, albumId, root)).toEqual({ removed: 1, skipped: false })
        const afterSync = db
            .prepare('SELECT storage_key FROM assets WHERE album_id = ?')
            .all(albumId) as { storage_key: string }[]
        expect(afterSync.map((row) => row.storage_key)).toEqual(['a.jpg'])

        addEscapeRow()
        expect(await unlinkMissingAssetsAsync(db, albumId, root)).toEqual({
            removed: 1,
            skipped: false,
        })
        const afterAsync = db
            .prepare('SELECT storage_key FROM assets WHERE album_id = ?')
            .all(albumId) as { storage_key: string }[]
        expect(afterAsync.map((row) => row.storage_key)).toEqual(['a.jpg'])
    })
})
