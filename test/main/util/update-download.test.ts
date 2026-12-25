import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
    downloadUpdateResumable,
    type ResumableUpdateDownloadOptions,
} from '../../../src/main/util/update-download.ts'

/** 测试用取消令牌：实现与 electron-updater 相同的最小接口。 */
class TestCancellationToken {
    cancelled = false
    private readonly handlers: (() => void)[] = []

    onCancel(handler: () => void): void {
        if (this.cancelled) {
            handler()
        } else {
            this.handlers.push(handler)
        }
    }

    cancel(): void {
        if (this.cancelled) {
            return
        }
        this.cancelled = true
        for (const handler of this.handlers.splice(0)) {
            handler()
        }
    }

    createPromise<T>(
        callback: (
            resolve: (value: T | PromiseLike<T>) => void,
            reject: (error: Error) => void,
            onCancel: (handler: () => void) => void,
        ) => void,
    ): Promise<T> {
        return new Promise<T>((resolve, reject) => {
            if (this.cancelled) {
                reject(new Error('cancelled'))
                return
            }
            this.onCancel(() => reject(new Error('cancelled')))
            callback(resolve, reject, (handler) => this.onCancel(handler))
        })
    }
}

const tempDirs: string[] = []

afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true })
    }
})

/**
 * 创建测试用更新缓存目录与目标路径。
 *
 * @returns 临时目录、目标路径
 */
function createTarget(): { root: string; destination: string } {
    const root = mkdtempSync(join(tmpdir(), 'picturex-update-download-'))
    tempDirs.push(root)
    return { root, destination: join(root, 'pending', 'temp-update.exe') }
}

/**
 * 创建支持 Range 的 fetch 替身。
 *
 * @param payload 完整文件内容
 * @param options 故障注入
 * @returns fetch 与请求记录
 */
function createRangeFetch(
    payload: Buffer,
    options: {
        failRangeStart?: number
        failOnce?: boolean
        onRequest?: () => void
        onDone?: () => void
    } = {},
): {
    fetch: (input: string, init?: RequestInit) => Promise<Response>
    ranges: string[]
    maxConcurrent: () => number
} {
    const ranges: string[] = []
    let active = 0
    let maxActive = 0
    let failed = false
    const etag = '"v1"'
    return {
        ranges,
        maxConcurrent: () => maxActive,
        fetch: async (input: string, init?: RequestInit): Promise<Response> => {
            if (input !== 'https://example.com/update.exe') {
                throw new Error(`unexpected url ${input}`)
            }
            const method = init?.method ?? 'GET'
            if (method === 'HEAD') {
                return new Response(null, {
                    status: 200,
                    headers: {
                        'content-length': String(payload.length),
                        'accept-ranges': 'bytes',
                        etag,
                    },
                })
            }
            const headers = (init?.headers ?? {}) as Record<string, string>
            const range = headers['Range'] ?? headers['range'] ?? ''
            ranges.push(range)
            const match = /^bytes=(\d+)-(\d+)$/.exec(range)
            const start = match ? Number(match[1]) : 0
            const end = match ? Number(match[2]) : payload.length - 1
            if (
                (options.failRangeStart !== undefined && start === options.failRangeStart) ||
                (options.failOnce === true && !failed)
            ) {
                if (options.failOnce === true && !failed) {
                    failed = true
                }
                throw new Error('network interrupted')
            }
            active += 1
            maxActive = Math.max(maxActive, active)
            options.onRequest?.()
            const slice = payload.subarray(start, end + 1)
            let finished = false
            const finish = (): void => {
                if (finished) {
                    return
                }
                finished = true
                active -= 1
                options.onDone?.()
            }
            const stream = new ReadableStream<Uint8Array>({
                start(controller): void {
                    setTimeout(() => {
                        if (finished) {
                            return
                        }
                        for (let offset = 0; offset < slice.length; offset += 7) {
                            controller.enqueue(slice.subarray(offset, offset + 7))
                        }
                        controller.close()
                        finish()
                    }, 1)
                },
                cancel(): void {
                    finish()
                },
            })
            return new Response(stream, {
                status: 206,
                headers: {
                    'content-range': `bytes ${String(start)}-${String(end)}/${String(payload.length)}`,
                    'content-length': String(slice.length),
                    etag,
                },
            })
        },
    }
}

/**
 * 构造下载选项。
 *
 * @param payload 完整内容
 * @param token 取消令牌
 * @param progress 进度收集数组
 * @returns 下载选项
 */
function createOptions(
    payload: Buffer,
    token: TestCancellationToken,
    progress: { percent: number; transferred: number }[] = [],
): ResumableUpdateDownloadOptions {
    return {
        cancellationToken: token,
        sha512: createHash('sha512').update(payload).digest('base64'),
        headers: { 'User-Agent': 'picturex-test' },
        onProgress: (entry) => {
            progress.push({ percent: entry.percent, transferred: entry.transferred })
        },
    }
}

describe('可续传多线程更新下载', () => {
    it('多路分片并发下载并完成摘要校验', async () => {
        const payload = Buffer.from(Array.from({ length: 100 }, (_, index) => index))
        const { destination } = createTarget()
        const token = new TestCancellationToken()
        const progress: { percent: number; transferred: number }[] = []
        const fake = createRangeFetch(payload)
        await downloadUpdateResumable(
            'https://example.com/update.exe',
            destination,
            createOptions(payload, token, progress),
            { fetch: fake.fetch, chunkSize: 16, concurrency: 3 },
        )
        expect(readFileSync(destination).equals(payload)).toBe(true)
        expect(fake.ranges).toHaveLength(Math.ceil(payload.length / 16))
        expect(fake.maxConcurrent()).toBeGreaterThan(1)
        expect(progress.at(-1)?.percent).toBe(100)
        expect(existsSync(join(destination, '..', '..', 'resume'))).toBe(true)
        expect(
            readdirSync(join(destination, '..', '..', 'resume')).some((name) =>
                name.endsWith('.part'),
            ),
        ).toBe(false)
    })

    it('中断后只补齐缺失分片，已完成分片不重复下载', async () => {
        const payload = Buffer.from(Array.from({ length: 96 }, (_, index) => index % 251))
        const { root, destination } = createTarget()
        const firstToken = new TestCancellationToken()
        const failing = createRangeFetch(payload, { failRangeStart: 16 })
        await expect(
            downloadUpdateResumable(
                'https://example.com/update.exe',
                destination,
                createOptions(payload, firstToken),
                {
                    fetch: failing.fetch,
                    chunkSize: 16,
                    concurrency: 1,
                    retryDelayMs: 1,
                },
            ),
        ).rejects.toThrow(/network interrupted/)
        expect(existsSync(destination)).toBe(false)
        const resumeDir = join(root, 'resume')
        const metaFiles = readdirSync(resumeDir).filter((name) => name.endsWith('.json'))
        expect(metaFiles).toHaveLength(1)
        const saved = JSON.parse(readFileSync(join(resumeDir, metaFiles[0] ?? ''), 'utf8')) as {
            completed: number[]
        }
        expect(saved.completed).toEqual([0])

        const secondToken = new TestCancellationToken()
        const resumed = createRangeFetch(payload)
        await downloadUpdateResumable(
            'https://example.com/update.exe',
            destination,
            createOptions(payload, secondToken),
            { fetch: resumed.fetch, chunkSize: 16, concurrency: 2 },
        )
        expect(readFileSync(destination).equals(payload)).toBe(true)
        // 第 0 个分片已持久化，续传时不应再请求 bytes=0-15。
        expect(resumed.ranges.some((range) => range === 'bytes=0-15')).toBe(false)
        expect(resumed.ranges.some((range) => range === 'bytes=16-31')).toBe(true)
    })

    it('摘要不匹配时清理续传文件并抛出可识别错误', async () => {
        const payload = Buffer.from('expected-update-payload')
        const { root, destination } = createTarget()
        const token = new TestCancellationToken()
        const fake = createRangeFetch(payload)
        const options = createOptions(payload, token)
        await expect(
            downloadUpdateResumable(
                'https://example.com/update.exe',
                destination,
                { ...options, sha512: 'wrong-digest' },
                { fetch: fake.fetch, chunkSize: 8, concurrency: 2 },
            ),
        ).rejects.toMatchObject({ code: 'ERR_CHECKSUM_MISMATCH' })
        expect(existsSync(destination)).toBe(false)
        expect(readdirSync(join(root, 'resume')).filter((name) => name.endsWith('.part'))).toEqual(
            [],
        )
    })

    it('取消令牌触发时中止在途下载并保留已下载分片', async () => {
        const payload = Buffer.from(Array.from({ length: 120 }, (_, index) => index))
        const { root, destination } = createTarget()
        const token = new TestCancellationToken()
        let requestCount = 0
        const fake = createRangeFetch(payload, {
            onRequest: () => {
                requestCount += 1
                if (requestCount === 1) {
                    token.cancel()
                }
            },
        })
        await expect(
            downloadUpdateResumable(
                'https://example.com/update.exe',
                destination,
                createOptions(payload, token),
                { fetch: fake.fetch, chunkSize: 16, concurrency: 1 },
            ),
        ).rejects.toBeTruthy()
        expect(existsSync(destination)).toBe(false)
        expect(readdirSync(join(root, 'resume')).length).toBeGreaterThan(0)
    })
})
