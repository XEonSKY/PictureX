import { mkdtempSync, rmSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
    openAppDatabase,
    type AppDatabase,
} from '../../../../../src/main/engine/data/database/index.ts'
import {
    crc32,
    getThumb,
    listThumbEntries,
    putThumb,
    readThumb,
    rewriteThumbPack,
    thumbPackPath,
} from '../../../../../src/main/engine/data/media/index.ts'

const albumId = '0a1b2c3d4e5f'

let workDir: string | undefined
let database: AppDatabase | undefined

/**
 * 创建临时缓存目录与数据库。
 *
 * @returns 缓存根目录
 */
function setup(): string {
    workDir = mkdtempSync(join(tmpdir(), 'picturex-thumb-'))
    database = openAppDatabase(join(workDir, 'app.db'))
    database
        .prepare(
            `INSERT INTO albums (id, root_path, name, format_version, revision, capabilities_json,
                status, last_opened_at, last_synced_at)
             VALUES (?, '', '相册', 2, 0, '{}', 'online', 1, 1)`,
        )
        .run(albumId)
    database
        .prepare(
            `INSERT INTO assets (album_id, seq, seq_hex, origin_device, global_id, storage_key,
                filename, ext, mime, kind, size, width, height, taken_at, added_at)
             VALUES (?, 1, '00000001', '7a3f91c2', ?, '0000/00000001.jpg', '00000001.jpg',
                'jpg', 'image/jpeg', 'image', 10, 100, 80, 1, 1)`,
        )
        .run(albumId, `7a3f91c2-${albumId}-00000001`)
    return workDir
}

afterEach(() => {
    database?.close()
    database = undefined
    if (workDir) {
        rmSync(workDir, { recursive: true, force: true })
        workDir = undefined
    }
})

describe('缩略图 pack', () => {
    it('追加、读取与 CRC 校验', async () => {
        const root = setup()
        const db = database!
        const first = Buffer.from('first-thumb')
        const second = Buffer.from('second-thumb')

        await putThumb({
            database: db,
            cacheRoot: root,
            albumId,
            assetSeq: 1,
            size: 256,
            data: first,
            fingerprint: 'f1',
        })
        await putThumb({
            database: db,
            cacheRoot: root,
            albumId,
            assetSeq: 1,
            size: 256,
            data: second,
            fingerprint: 'f2',
        })

        expect(await getThumb(db, root, albumId, 1, 256)).toEqual(second)
        const entries = await listThumbEntries(thumbPackPath(root, 256))
        expect(entries).toHaveLength(2)
        expect(await readThumb(thumbPackPath(root, 256), entries[0]!)).toEqual(first)
        expect(crc32(first)).toBe(entries[0]!.crc32)
    })

    it('重复扫描复用结果，文件消失后不返回旧缓存', async () => {
        const root = setup()
        const pack = thumbPackPath(root, 256)
        await putThumb({
            database: database!,
            cacheRoot: root,
            albumId,
            assetSeq: 1,
            size: 256,
            data: Buffer.from('cached-thumb'),
            fingerprint: 'cache',
        })

        const first = await listThumbEntries(pack)
        const again = await listThumbEntries(pack)
        expect(again).toEqual(first)
        expect(again).not.toBe(first)

        // 缓存不能盖过「文件已经不在」这个事实。
        unlinkSync(pack)
        expect(await listThumbEntries(pack)).toEqual([])
    })

    it('索引缺失时返回 null', async () => {
        const root = setup()
        expect(await getThumb(database!, root, albumId, 99, 256)).toBeNull()
    })

    it('按保留条目压缩并保持可读', async () => {
        const root = setup()
        const pack = thumbPackPath(root, 256)
        const first = Buffer.from('keep')
        const second = Buffer.from('drop')
        const a = await putThumb({
            database: database!,
            cacheRoot: root,
            albumId,
            assetSeq: 1,
            size: 256,
            data: first,
            fingerprint: 'a',
        })
        await putThumb({
            database: database!,
            cacheRoot: root,
            albumId,
            assetSeq: 2,
            size: 256,
            data: second,
            fingerprint: 'b',
        })
        const entries = await listThumbEntries(pack)
        const rewritten = await rewriteThumbPack(pack, `${pack}.new`, [entries[0]!])
        expect(rewritten).toHaveLength(1)
        expect(await readThumb(`${pack}.new`, rewritten[0]!)).toEqual(first)
        expect(a.entry.length).toBe(first.length)
    })
})
