/**
 * 相册解绑时插件要主动广播 pixiv.refresh，渲染层才能在没有任务进度的情况下刷新列表。
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { EngineEvent, PixivRefreshEvent } from '@picturex/contracts'
import { emit } from '@picturex/core/hooks'
import { openPixivDatabase as openAppDatabase, type AppDatabase } from '../test-db.ts'
import { createEngine, configVersion, defaultSettings, type Engine } from '../engine.ts'

const albumId = 'aaaaaaaaaaaa'
let engine: Engine | undefined
let dataDir: string | undefined
let database: AppDatabase | undefined

afterEach(() => {
    database?.close()
    database = undefined
    engine?.close()
    engine = undefined
    if (dataDir) {
        rmSync(dataDir, { recursive: true, force: true })
        dataDir = undefined
    }
})

describe('相册解绑广播', () => {
    it('删掉关联后推送 pixiv.refresh，作用域覆盖全部列表', async () => {
        dataDir = mkdtempSync(join(tmpdir(), 'picturex-pixiv-unbind-event-'))
        writeFileSync(
            join(dataDir, 'config.json'),
            JSON.stringify({
                version: configVersion,
                dataDir: null,
                settings: { ...defaultSettings, hfMirrorMode: 'official', proxyMode: 'none' },
            }),
        )
        const events: EngineEvent[] = []
        engine = await createEngine({
            dataDir,
            seedSample: false,
            logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
            events: (event) => events.push(event),
        })
        const db = openAppDatabase(engine.dbPath)
        database = db
        db.prepare(
            'INSERT INTO albums (id, root_path, name, format_version) VALUES (?, ?, ?, ?)',
        ).run(albumId, join(dataDir, albumId), '解绑相册', 1)
        db.prepare(
            `INSERT INTO pixiv_illusts (
                id, title, user_name, user_id, page_count, thumb_url, tags_json,
                translated_tags_json, page_urls_json, is_ugoira, fetched_at, status, updated_at
            ) VALUES ('100', '作品', '作者', '77', 1, NULL, '[]', '[]', '[]', 0, 1000, 'ok', 1000)`,
        ).run()
        db.prepare(
            `INSERT INTO pixiv_links (album_id, asset_seq, illust_id, page_index)
             VALUES (?, 1, '100', 0)`,
        ).run(albumId)

        // 直接走 core 事件总线，等价于 linked.ts 里 unlinkMissingAssets 的广播。
        emit('album.unlinked', { database: db, albumId })

        const refresh = events.find(
            (event): event is PixivRefreshEvent => event.type === 'pixiv.refresh',
        )
        expect(refresh).toMatchObject({
            type: 'pixiv.refresh',
            scope: 'all',
            albumId,
            reason: 'album.unlinked',
        })
        expect(typeof refresh?.at).toBe('number')
        expect(
            db.prepare('SELECT COUNT(*) AS count FROM pixiv_links WHERE album_id = ?').get(albumId),
        ).toMatchObject({ count: 0 })
    })
})
