/**
 * 相册解绑/删除后的 Pixiv 清理：直接验证 `cleanupUnlinkedAlbum` 删掉该相册登记的关联行，
 * 并把孤儿作品对应的作者本地封面键（mark）重置为空，让查询层回退远程地址。
 *
 * `pixiv.refresh` 广播由内核模块装配负责，不再走已移除的全局事件总线；
 * 这里只保留可观测的数据清理断言，不组装模块、不依赖事件触发。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
    openPixivDatabase as openAppDatabase,
    type AppDatabase,
} from '../../../helpers/pixiv-test-db.ts'
import { createPixivImageCache } from '../../../../src/main/engine/pixiv/image-cache.ts'
import { cleanupUnlinkedAlbum } from '../../../../src/main/engine/pixiv/unbind.ts'

const albumId = 'aaaaaaaaaaaa'
const thumbUrl = 'https://i.pximg.net/img-master/100_p0_square1200.jpg'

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

describe('相册解绑清理', () => {
    it('删掉关联行并把作者本地封面键回退为空', async () => {
        dataDir = mkdtempSync(join(tmpdir(), 'picturex-pixiv-unbind-event-'))
        const db = openAppDatabase(join(dataDir, 'app.db'))
        database = db
        db.prepare(
            'INSERT INTO albums (id, root_path, name, format_version) VALUES (?, ?, ?, ?)',
        ).run(albumId, join(dataDir, albumId), '解绑相册', 1)
        db.prepare(
            `INSERT INTO pixiv_illusts (
                id, title, user_name, user_id, page_count, thumb_url, tags_json,
                translated_tags_json, page_urls_json, is_ugoira, fetched_at, status, updated_at
            ) VALUES ('100', '作品', '作者', '77', 1, ?, '[]', '[]', '[]', 0, 1000, 'ok', 1000)`,
        ).run(thumbUrl)
        db.prepare(
            `INSERT INTO pixiv_links (album_id, asset_seq, illust_id, page_index)
             VALUES (?, 1, '100', 0)`,
        ).run(albumId)
        // 封面键非空、头像为 NULL：作品成为孤儿后本地封面键应被清空，远程地址保留。
        db.prepare(
            `INSERT INTO pixiv_authors (user_id, user_name, avatar_url, cover_url,
                cover_local_key, cover_fetched_at)
             VALUES ('77', '作者', NULL, ?, 'local-100', 1000)`,
        ).run(thumbUrl)

        const cache = createPixivImageCache({ dataDir })
        const result = await cleanupUnlinkedAlbum({ database: db, cache, albumId })

        expect(result.links).toBe(1)
        expect(
            db.prepare('SELECT COUNT(*) AS count FROM pixiv_links WHERE album_id = ?').get(albumId),
        ).toMatchObject({ count: 0 })
        expect(
            db
                .prepare(
                    "SELECT cover_url, cover_local_key FROM pixiv_authors WHERE user_id = '77'",
                )
                .get(),
        ).toMatchObject({ cover_url: thumbUrl, cover_local_key: null })
    })
})
