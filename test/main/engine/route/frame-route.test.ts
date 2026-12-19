/**
 * 视频预览帧路由：缓存命中、参数校验、非视频拒绝与文件缺失。
 *
 * 抽帧执行器在本测未注入（路由层无法注入），因此用例预置缓存文件走命中路径，
 * ffmpeg 的真实抽取由 `media/video/frame.test.ts` 用注入执行器覆盖。
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openAppDatabase, type AppDatabase } from '../../../../src/main/engine/data/database'
import { createEngine, defaultSettings, type Engine } from '../../../../src/main/engine/index.ts'

let engine: Engine | undefined
let database: AppDatabase | undefined
let dataDir: string | undefined
let albumRoot: string | undefined

/**
 * 创建带一个关联相册与三条资产行的临时引擎。
 *
 * @returns 引擎、数据库与相册 ID
 */
async function createFixture(): Promise<{ created: Engine; db: AppDatabase; albumId: string }> {
    dataDir = mkdtempSync(join(tmpdir(), 'picturex-frame-route-'))
    albumRoot = join(dataDir, 'source')
    mkdirSync(albumRoot, { recursive: true })
    writeFileSync(join(albumRoot, 'clip.mp4'), 'fake-video')
    writeFileSync(
        join(dataDir, 'config.json'),
        JSON.stringify({
            version: 1,
            dataDir: null,
            settings: { ...defaultSettings, hfMirrorMode: 'official' },
        }),
    )
    engine = await createEngine({
        dataDir,
        seedSample: true,
        logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    })
    database = openAppDatabase(join(dataDir, 'app.db'))
    const albumId = 'aaaabbbbcccc'
    database
        .prepare(
            `INSERT INTO albums (id, root_path, name, format_version, kind)
             VALUES (?, ?, ?, 1, 'linked')`,
        )
        .run(albumId, albumRoot, '视频相册')
    const insertAsset = database.prepare(
        `INSERT INTO assets (
            album_id, seq, seq_hex, origin_device, global_id, storage_key,
            filename, ext, mime, kind, sha256, duration_ms, added_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    insertAsset.run(
        albumId,
        1,
        '00000001',
        '00000001',
        '00000001-aaaabbbbcccc-00000001',
        'clip.mp4',
        'clip.mp4',
        'mp4',
        'video/mp4',
        'video',
        'deadbeef',
        5000,
        1,
    )
    insertAsset.run(
        albumId,
        2,
        '00000002',
        '00000001',
        '00000001-aaaabbbbcccc-00000002',
        'photo.jpg',
        'photo.jpg',
        'jpg',
        'image/jpeg',
        'image',
        null,
        null,
        2,
    )
    insertAsset.run(
        albumId,
        3,
        '00000003',
        '00000001',
        '00000001-aaaabbbbcccc-00000003',
        'gone.mp4',
        'gone.mp4',
        'mp4',
        'video/mp4',
        'video',
        'cafebabe',
        5000,
        3,
    )
    return { created: engine, db: database, albumId }
}

/**
 * 调用路由并返回原始信封。
 *
 * @param path 路径
 * @param query 查询参数
 * @returns 响应信封
 */
async function request(
    path: string,
    query: Record<string, string> = {},
): Promise<Awaited<ReturnType<Engine['handle']>>> {
    return engine!.handle({ id: 'r', method: 'GET', path, params: {}, query, body: undefined })
}

afterEach(() => {
    database?.close()
    database = undefined
    engine?.close()
    engine = undefined
    if (dataDir && existsSync(dataDir)) {
        rmSync(dataDir, { recursive: true, force: true })
    }
    dataDir = undefined
    albumRoot = undefined
})

describe('视频预览帧路由', () => {
    it('命中缓存时返回签名地址', async () => {
        const { albumId } = await createFixture()
        mkdirSync(join(dataDir as string, 'cache', 'video-frame'), { recursive: true })
        writeFileSync(
            join(dataDir as string, 'cache', 'video-frame', 'deadbeef-320-1000.jpg'),
            'frame',
        )

        const response = await request(`/albums/${albumId}/assets/1/frame`, {
            t: '1000',
            w: '320',
        })

        expect(response.ok).toBe(true)
        if (!response.ok) {
            return
        }
        const url = (response.data as { url: string }).url
        expect(url.startsWith('pxfile://local/file?')).toBe(true)
        expect(url).toContain('sig=')
    })

    it('时间点超出时长或宽度越界时拒绝', async () => {
        const { albumId } = await createFixture()
        const tooLate = await request(`/albums/${albumId}/assets/1/frame`, { t: '9000' })
        expect(tooLate.ok).toBe(false)
        if (!tooLate.ok) {
            expect(tooLate.error.code).toBe('BAD_REQUEST')
        }
        const negative = await request(`/albums/${albumId}/assets/1/frame`, { t: '-1' })
        expect(negative.ok).toBe(false)
        const narrow = await request(`/albums/${albumId}/assets/1/frame`, {
            t: '0',
            w: '100',
        })
        expect(narrow.ok).toBe(false)
    })

    it('非视频资产返回 BAD_REQUEST', async () => {
        const { albumId } = await createFixture()
        const response = await request(`/albums/${albumId}/assets/2/frame`, { t: '0' })
        expect(response.ok).toBe(false)
        if (!response.ok) {
            expect(response.error.code).toBe('BAD_REQUEST')
            expect(response.error.message).toContain('不是视频')
        }
    })

    it('视频文件缺失时返回 NOT_FOUND', async () => {
        const { albumId } = await createFixture()
        const response = await request(`/albums/${albumId}/assets/3/frame`, { t: '0' })
        expect(response.ok).toBe(false)
        if (!response.ok) {
            expect(response.error.code).toBe('NOT_FOUND')
        }
    })
})
