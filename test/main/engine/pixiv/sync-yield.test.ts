/**
 * Pixiv 同步的响应性回归：本地缓存整批命中时也必须周期性让出事件循环，
 * 否则主进程会在整个同步期间无法处理 IPC、窗口事件与媒体协议请求（整软件卡顿）。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
    openPixivDatabase as openAppDatabase,
    type AppDatabase,
} from '../../../helpers/pixiv-test-db'
import { savePixivCredentials } from '../../../../src/main/domain/pixiv/credentials.ts'
import { syncAlbumPixiv } from '../../../../src/main/domain/pixiv/sync.ts'

/** 测试相册 ID。 */
const albumId = '0123456789ab'

let dataDir: string | undefined
let database: AppDatabase | undefined

afterEach(() => {
    database?.close()
    database = undefined
    if (dataDir) {
        rmSync(dataDir, { recursive: true, force: true })
        dataDir = undefined
    }
})

/**
 * 构造一批「本地缓存完整且文件仍在」的待同步资产。
 *
 * @param count 资产数量
 * @returns 应用数据库与数据目录
 */
function createCachedFixture(count: number): { db: AppDatabase; dir: string } {
    const dir = mkdtempSync(join(tmpdir(), 'picturex-pixiv-sync-yield-'))
    dataDir = dir
    const db = openAppDatabase(join(dir, 'app.db'))
    database = db
    const albumRoot = join(dir, 'album')
    db.prepare('INSERT INTO albums (id, root_path, name, format_version) VALUES (?, ?, ?, ?)').run(
        albumId,
        albumRoot,
        '测试相册',
        1,
    )
    const insertAsset = db.prepare(
        `INSERT INTO assets (
            album_id, seq, seq_hex, origin_device, global_id, storage_key,
            filename, ext, mime, kind, added_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    const insertWork = db.prepare(
        `INSERT INTO pixiv_illusts (
            id, title, user_name, user_id, page_count, thumb_url, tags_json,
            translated_tags_json, page_urls_json, is_ugoira, fetched_at, status, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'ok', ?)`,
    )
    for (let index = 0; index < count; index += 1) {
        const seq = index + 1
        const seqHex = seq.toString(16).padStart(8, '0')
        const illustId = String(123_456 + index)
        const storageKey = `photo_${String(index)}.jpg`
        insertAsset.run(
            albumId,
            seq,
            seqHex,
            '00000001',
            `00000001-${albumId}-${seqHex}`,
            storageKey,
            `${illustId}_p0.jpg`,
            'jpg',
            'image/jpeg',
            'image',
            1000 + index,
        )
        const target = join(albumRoot, storageKey)
        mkdirSync(dirname(target), { recursive: true })
        writeFileSync(target, 'x')
        insertWork.run(
            illustId,
            '本地标题',
            '本地作者',
            '77',
            1,
            `https://img/${illustId}_square.jpg`,
            '["風景"]',
            '["风景"]',
            JSON.stringify([`https://img/${illustId}_p0.jpg`]),
            Date.now(),
            Date.now(),
        )
    }
    savePixivCredentials(dir, {
        refreshToken: 'refresh-token',
        accessToken: 'access-token',
        accessTokenExpiresAt: Date.now() + 3_600_000,
        lastSyncAt: null,
        userId: '42',
    })
    return { db, dir }
}

describe('Pixiv 同步响应性', () => {
    it('本地缓存整批命中时每个资产之间让出事件循环', async () => {
        const { db, dir } = createCachedFixture(20)
        let finished = false
        let tickedDuringSync = false
        let timer: NodeJS.Immediate | undefined
        try {
            const result = await syncAlbumPixiv({
                database: db,
                dataDir: dir,
                albumId,
                downloadMissingPages: false,
                waitIfPaused: async () => {},
                clientFactory: () => ({
                    illustDetail: async () => {
                        throw new Error('缓存完整且文件在时不应请求上游详情')
                    },
                }),
                onProgress: (progress) => {
                    // 第一条资产处理完后排一个宏任务：同步如果一直不让出事件循环，
                    // 这个回调只会在整个同步返回之后才执行。
                    if (progress.done >= 1 && timer === undefined) {
                        timer = setImmediate(() => {
                            if (!finished) {
                                tickedDuringSync = true
                            }
                        })
                    }
                },
            })
            expect(result.linked).toBe(20)
            expect(result.fromCache).toBe(20)
            expect(result.fetched).toBe(0)
        } finally {
            finished = true
            if (timer !== undefined) {
                clearImmediate(timer)
            }
        }
        expect(tickedDuringSync).toBe(true)
    })
})
