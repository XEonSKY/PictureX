/**
 * 本地图缺失补全的路由冒烟：起任务返回 taskId、进度落到任务中心、取消落 cancelled。
 *
 * 与补全单测的分工：单测验证逐页回填逻辑，这里只验证引擎把这件活接进了任务中心，
 * 因此整批补全用一个「有多少页就补多少页」的桩相册，上游请求由 fetch 桩直接返回 PNG。
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { waitForValue, waitUntil } from '../../../helpers/async'
import sharp from 'sharp'
import { createEngine, type Engine } from '../../../helpers/pixiv-engine'
import {
    openPixivDatabase as openAppDatabase,
    type AppDatabase,
} from '../../../helpers/pixiv-test-db'
import { PIXIV_LOCAL_FILE_MISSING } from '../../../../src/main/domain/pixiv/local-cache.ts'
import { savePixivCredentials } from '../../../../src/main/domain/pixiv/credentials.ts'
import { commandRequest } from '../../../helpers/command-request'

/** 测试相册 ID。 */
let albumId = ''
let dataDir: string | undefined
let engine: Engine | undefined
let database: AppDatabase | undefined

/** 任务摘要子集。 */
interface TaskLike {
    readonly type: string
    readonly status: string
    readonly progress: number
    readonly total: number
    readonly current?: string | null
    /** 任务结果，按契约 pixivRestoreResultSchema 的字段 */
    readonly result: {
        works: number
        downloaded: number
        failed: number
        skipped: number
        thumbs: number
        originals: number
    } | null
}

/**
 * 调用引擎路由，失败时抛错。
 *
 * @param command 命令名
 * @param input 参数、查询与请求体
 * @returns 响应数据
 */
async function call<T>(
    command: string,
    input: { params?: Record<string, string>; query?: Record<string, string>; body?: unknown } = {},
): Promise<T> {
    const response = await engine!.handle(commandRequest(command, { id: 'r', ...input }))
    if (!response.ok) {
        throw new Error('路由失败 ' + JSON.stringify(response.error))
    }
    return response.data as T
}

/**
 * 轮询等待任务结束。
 *
 * @param taskId 任务 ID
 * @returns 任务摘要
 */
async function waitTask(taskId: string): Promise<TaskLike> {
    return waitForValue(
        async () => {
            const task = await call<TaskLike>('getTask', { params: { taskId } })
            const done =
                task.status === 'completed' ||
                task.status === 'failed' ||
                task.status === 'cancelled'
            return done ? task : null
        },
        { timeoutMs: 20_000, message: '任务超时' },
    )
}

/**
 * 生成纯色 PNG，作为上游补全的返回体。
 *
 * @returns PNG 字节
 */
async function pngBytes(): Promise<Buffer> {
    return sharp({ create: { width: 16, height: 12, channels: 3, background: '#22aa66' } })
        .png()
        .toBuffer()
}

/**
 * 建一个在线相册并写入若干被标记为文件缺失的 Pixiv 资产（文件都不在盘上）。
 *
 * @param pages 缺失页数
 * @returns 相册 ID
 */
async function seedAlbum(pages: number): Promise<string> {
    dataDir = mkdtempSync(join(tmpdir(), 'picturex-pixiv-restore-route-'))
    engine = await createEngine({
        dataDir,
        logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    })
    const album = await call<{ id: string }>('createAlbum', { body: { name: '补全相册' } })
    albumId = album.id
    database = openAppDatabase(join(dataDir, 'app.db'))
    // 相册根必须真实存在：补全要在其 media 下回填文件。
    const root = join(dataDir, 'album')
    mkdirSync(join(root, 'media'), { recursive: true })
    database
        .prepare('UPDATE albums SET root_path = ?, kind = ? WHERE id = ?')
        .run(root, 'local', albumId)

    const illustId = '99999999'
    const urls: string[] = []
    const insertAsset = database.prepare(
        `INSERT INTO assets (album_id, seq, seq_hex, origin_device, global_id, storage_key,
            filename, ext, mime, kind, size, width, height, sha256, taken_at, added_at)
         VALUES (?, ?, ?, '00000001', ?, ?, ?, 'jpg', 'image/jpeg', 'image', 1000, 8, 6, 'old', 1, 1)`,
    )
    for (let index = 0; index < pages; index += 1) {
        const seq = index + 1
        const seqHex = String(seq).padStart(8, '0')
        insertAsset.run(
            albumId,
            seq,
            seqHex,
            `00000001-${albumId}-${seqHex}`,
            `${seqHex.slice(0, 4)}/${seqHex}.jpg`,
            `${illustId}_p${String(index)}.jpg`,
        )
        database
            .prepare(
                'INSERT INTO pixiv_links (album_id, asset_seq, illust_id, page_index) VALUES (?, ?, ?, ?)',
            )
            .run(albumId, seq, illustId, index)
        urls.push(`https://i.pximg.net/img-original/img/${illustId}_p${String(index)}.png`)
    }
    database
        .prepare(
            'INSERT INTO pixiv_marks (album_id, illust_id, status, checked_at) VALUES (?, ?, ?, 1)',
        )
        .run(albumId, illustId, PIXIV_LOCAL_FILE_MISSING)
    database
        .prepare(
            `INSERT INTO pixiv_illusts (id, title, user_name, user_id, page_count, thumb_url, tags_json,
                translated_tags_json, page_urls_json, is_ugoira, fetched_at, status, updated_at)
             VALUES (?, '多页作品', '画师', '77', ?, NULL, '[]', '[]', ?, 0, 1, 'ok', 1)`,
        )
        .run(illustId, pages, JSON.stringify(urls))
    savePixivCredentials(dataDir, {
        refreshToken: 'refresh-token',
        accessToken: 'access-token',
        accessTokenExpiresAt: Date.now() + 3600_000,
        lastSyncAt: null,
        userId: '42',
    })
    return albumId
}

/**
 * 用本地 PNG 替掉真实上游取图，记录每次请求的地址。
 *
 * @param delayMs 每个响应前的延迟
 * @returns 请求地址列表
 */
function stubNetwork(delayMs = 0): string[] {
    const requested: string[] = []
    const png = undefined as unknown as Buffer
    void png
    // 走真实模块网络栈（undici + 代理），只把 fetch 换成不发请求的桩。
    const globalFetch = globalThis.fetch
    globalThis.fetch = (async (input: string | URL | Request) => {
        const url =
            typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        requested.push(url)
        if (delayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, delayMs))
        }
        return new Response(new Uint8Array(await pngBytes()), {
            status: 200,
            headers: { 'content-type': 'image/png' },
        })
    }) as typeof fetch
    return Object.assign(requested, {
        restore: () => {
            globalThis.fetch = globalFetch
        },
    })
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
    albumId = ''
})

describe('Pixiv 缺失补全路由', () => {
    it('起任务返回 taskId，完成后结果符合契约', async () => {
        await seedAlbum(2)
        const requested = stubNetwork()
        try {
            const started = await call<{ taskId: string }>('restoreMissingPixiv', {
                params: { albumId },
                body: { target: 'original' },
            })
            expect(typeof started.taskId).toBe('string')
            const task = await waitTask(started.taskId)
            expect(task.type).toBe('pixiv-restore')
            expect(task.status).toBe('completed')
            // 进度接在任务中心：总数是待补页数，完成时打满。
            expect(task.total).toBe(2)
            expect(task.progress).toBe(2)
            expect(task.result).toMatchObject({
                works: 1,
                downloaded: 2,
                failed: 0,
                skipped: 0,
                thumbs: 2,
                originals: 2,
            })
            expect(requested).toHaveLength(2)
        } finally {
            ;(requested as unknown as { restore: () => void }).restore()
        }
    })

    it('取消后任务落到 cancelled，不会停在运行中', async () => {
        await seedAlbum(3)
        const requested = stubNetwork(60)
        try {
            const started = await call<{ taskId: string }>('restoreMissingPixiv', {
                params: { albumId },
                body: { target: 'original' },
            })
            // 等上游请求真正发出（任务在途），再取消，确保取消落在运行中的任务上。
            await waitUntil(() => requested.length > 0)
            await call('cancelTask', { params: { taskId: started.taskId }, body: {} })
            const task = await waitTask(started.taskId)
            expect(task.status).toBe('cancelled')
        } finally {
            ;(requested as unknown as { restore: () => void }).restore()
        }
    })
})
