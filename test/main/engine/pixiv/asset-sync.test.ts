import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AppError } from '../../../../src/renderer/contracts'
import {
    openPixivDatabase as openAppDatabase,
    type AppDatabase,
} from '../../../helpers/pixiv-test-db.ts'
import type { PixivIllustDetail } from '../../../../src/main/engine/pixiv/client.ts'
import { savePixivCredentials } from '../../../../src/main/engine/pixiv/credentials.ts'
import { syncAssetPixiv } from '../../../../src/main/engine/pixiv/sync.ts'

/** 测试相册 ID。 */
const ALBUM_ID = 'a1b2c3d4e5f6'

/** 测试资产序号。 */
const SEQ = 1

/** 测试作品号。 */
const ILLUST_ID = '12345678'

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
 * 建临时数据目录、数据库与一张带作品号的资产。
 *
 * @returns 数据目录
 */
function setup(): string {
    workDir = mkdtempSync(join(tmpdir(), 'picturex-asset-sync-'))
    savePixivCredentials(workDir, {
        refreshToken: 'refresh-token',
        accessToken: 'access-token',
        accessTokenExpiresAt: Date.now() + 3600_000,
        lastSyncAt: null,
        userId: '77',
        userName: '测试账号',
    })
    database = openAppDatabase(join(workDir, 'app.db'))
    database
        .prepare(
            `INSERT INTO assets (album_id, seq, seq_hex, origin_device, global_id, storage_key,
                filename, ext, mime, kind, added_at)
             VALUES (?, ?, '00000001', 'device01', 'device01-a1b2c3d4e5f6-00000001',
                'media/00000001.jpg', ?, 'jpg', 'image/jpeg', 'image', 1)`,
        )
        .run(ALBUM_ID, SEQ, `${ILLUST_ID}_p0.jpg`)
    return workDir
}

/**
 * 构造上游详情。
 *
 * @returns 插画详情
 */
function detail(): PixivIllustDetail {
    return {
        id: ILLUST_ID,
        title: '上游标题',
        userName: '画师',
        userId: '77',
        authorAvatarUrl: null,
        pageCount: 2,
        urls: ['https://img/p0.jpg', 'https://img/p1.jpg'],
        thumbUrl: 'https://img/square.jpg',
        tags: ['cat'],
        translatedTags: [],
        isUgoira: false,
    }
}

/**
 * 构造记录调用次数的假客户端工厂。
 *
 * @param impl 详情实现
 * @returns 调用计数与工厂
 */
function fakeFactory(impl: (id: string) => Promise<PixivIllustDetail>): {
    calls: string[]
    factory: (token: string) => { illustDetail: (id: string) => Promise<PixivIllustDetail> }
} {
    const calls: string[] = []
    return {
        calls,
        factory: () => ({
            illustDetail: async (id: string) => {
                calls.push(id)
                return impl(id)
            },
        }),
    }
}

describe('单作品 Pixiv 同步', () => {
    it('本地为空时请求一次上游并写回本地作品与标签', async () => {
        const dir = setup()
        const { calls, factory } = fakeFactory(async () => detail())

        const work = await syncAssetPixiv({
            database: database!,
            dataDir: dir,
            albumId: ALBUM_ID,
            seq: SEQ,
            clientFactory: factory,
        })

        expect(calls).toEqual([ILLUST_ID])
        expect(work).toMatchObject({
            illustId: ILLUST_ID,
            title: '上游标题',
            pageCount: 2,
            pageUrls: ['https://img/p0.jpg', 'https://img/p1.jpg'],
            status: 'ok',
        })
    })

    it('本地已有完整数据时不再请求上游；refresh 才重新拉取', async () => {
        const dir = setup()
        const { calls, factory } = fakeFactory(async () => detail())
        const base = {
            database: database!,
            dataDir: dir,
            albumId: ALBUM_ID,
            seq: SEQ,
            clientFactory: factory,
        }

        await syncAssetPixiv(base)
        await syncAssetPixiv(base)
        expect(calls).toHaveLength(1)

        await syncAssetPixiv({ ...base, refresh: true })
        expect(calls).toHaveLength(2)
    })

    it('上游 404 抛出 NOT_FOUND 并写入 missing 状态', async () => {
        const dir = setup()
        const { factory } = fakeFactory(async () => {
            throw new AppError('NOT_FOUND', 'Pixiv 作品不存在或已删除')
        })

        await expect(
            syncAssetPixiv({
                database: database!,
                dataDir: dir,
                albumId: ALBUM_ID,
                seq: SEQ,
                clientFactory: factory,
            }),
        ).rejects.toMatchObject({ code: 'NOT_FOUND' })

        const row = database!
            .prepare('SELECT status FROM pixiv_illusts WHERE id = ?')
            .get(ILLUST_ID) as { status: string } | undefined
        expect(row?.status).toBe('missing')
    })

    it('文件名没有作品号时直接报 BAD_REQUEST，不创建客户端', async () => {
        const dir = setup()
        database!
            .prepare('UPDATE assets SET filename = ? WHERE album_id = ? AND seq = ?')
            .run('plain.jpg', ALBUM_ID, SEQ)
        const { calls, factory } = fakeFactory(async () => detail())

        await expect(
            syncAssetPixiv({
                database: database!,
                dataDir: dir,
                albumId: ALBUM_ID,
                seq: SEQ,
                clientFactory: factory,
            }),
        ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
        expect(calls).toHaveLength(0)
    })
})
