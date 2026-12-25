import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateRawSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { waitUntil } from '../../../helpers/async'
import { PixivClient } from '../../../../src/main/domain/pixiv/client.ts'
import {
    convertUgoira,
    extractZipEntries,
    getUgoiraMeta,
    resolveUgoiraCachePaths,
} from '../../../../src/main/domain/pixiv/ugoira.ts'

/** ZIP 待写入条目。 */
interface ZipFixtureEntry {
    /** 条目路径 */
    readonly name: string
    /** 原始内容 */
    readonly data: Buffer
    /** 压缩方式：0 存储，8 deflate */
    readonly method: number
}

/**
 * 构造仅含本地文件头、中央目录与结束记录的最小 ZIP。
 *
 * @param entries 条目列表
 * @returns ZIP 字节
 */
function buildZip(entries: readonly ZipFixtureEntry[]): Buffer {
    const localParts: Buffer[] = []
    const centralParts: Buffer[] = []
    let localOffset = 0
    for (const entry of entries) {
        const name = Buffer.from(entry.name, 'utf8')
        const compressed = entry.method === 8 ? deflateRawSync(entry.data) : Buffer.from(entry.data)

        const local = Buffer.alloc(30)
        local.writeUInt32LE(0x04034b50, 0)
        local.writeUInt16LE(20, 4)
        local.writeUInt16LE(entry.method, 8)
        local.writeUInt32LE(compressed.length, 18)
        local.writeUInt32LE(entry.data.length, 22)
        local.writeUInt16LE(name.length, 26)
        localParts.push(local, name, compressed)

        const central = Buffer.alloc(46)
        central.writeUInt32LE(0x02014b50, 0)
        central.writeUInt16LE(20, 4)
        central.writeUInt16LE(20, 6)
        central.writeUInt16LE(entry.method, 10)
        central.writeUInt32LE(compressed.length, 20)
        central.writeUInt32LE(entry.data.length, 24)
        central.writeUInt16LE(name.length, 28)
        central.writeUInt32LE(localOffset, 42)
        centralParts.push(central, name)

        localOffset += 30 + name.length + compressed.length
    }

    const centralDirectory = Buffer.concat(centralParts)
    const localFiles = Buffer.concat(localParts)
    const end = Buffer.alloc(22)
    end.writeUInt32LE(0x06054b50, 0)
    end.writeUInt16LE(entries.length, 8)
    end.writeUInt16LE(entries.length, 10)
    end.writeUInt32LE(centralDirectory.length, 12)
    end.writeUInt32LE(localFiles.length, 16)
    return Buffer.concat([localFiles, centralDirectory, end])
}

/**
 * 创建响应。
 *
 * @param body 响应体
 * @returns 响应
 */
function jsonResponse(body: unknown): Response {
    return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
    })
}

describe('Ugoira ZIP 解压', () => {
    it('同时解压 stored 与 deflate 条目', () => {
        const stored = Buffer.from('hello stored')
        const deflated = Buffer.from('deflate payload '.repeat(4))
        const archive = buildZip([
            { name: '000000.jpg', data: stored, method: 0 },
            { name: 'nested/000001.jpg', data: deflated, method: 8 },
        ])

        const entries = extractZipEntries(archive)

        expect(entries.map((entry) => entry.name)).toEqual(['000000.jpg', 'nested/000001.jpg'])
        expect(entries[0]?.data.equals(stored)).toBe(true)
        expect(entries[1]?.data.equals(deflated)).toBe(true)
    })

    it('缺少中央目录时抛出', () => {
        expect(() => extractZipEntries(Buffer.from('not a zip'))).toThrow('中央目录')
    })
})

describe('Ugoira 元数据', () => {
    it('解析 zip_urls.medium 与 frames', async () => {
        let requestedUrl = ''
        const client = new PixivClient({
            accessToken: 'token',
            minIntervalMs: 0,
            fetchImpl: (async (input: string | URL | Request) => {
                requestedUrl = String(input)
                return jsonResponse({
                    ugoira_metadata: {
                        zip_urls: { medium: 'https://i.pximg.net/ugoira/1.zip' },
                        frames: [
                            { file: '000000.jpg', delay: 100 },
                            { file: '000001.jpg', delay: 60 },
                        ],
                    },
                })
            }) as typeof fetch,
        })

        const meta = await client.ugoiraMeta('42')

        expect(requestedUrl).toContain('/v1/ugoira/metadata')
        expect(requestedUrl).toContain('illust_id=42')
        expect(meta).toEqual({
            zipUrl: 'https://i.pximg.net/ugoira/1.zip',
            frames: [
                { file: '000000.jpg', delay: 100 },
                { file: '000001.jpg', delay: 60 },
            ],
        })
    })

    it('getUgoiraMeta 透传客户端结果', async () => {
        const meta = {
            zipUrl: 'https://i.pximg.net/ugoira/2.zip',
            frames: [{ file: '000000.jpg', delay: 80 }],
        }
        const result = await getUgoiraMeta({ ugoiraMeta: async () => meta }, '42')
        expect(result).toEqual(meta)
    })
})

describe('Ugoira 转换缓存与取消', () => {
    /** 每个用例独立的数据目录。 */
    let dataDir = ''

    beforeEach(() => {
        dataDir = mkdtempSync(join(tmpdir(), 'picturex-ugoira-test-'))
    })

    afterEach(() => {
        rmSync(dataDir, { recursive: true, force: true })
    })

    /** 两帧动图的元数据。 */
    const meta = {
        zipUrl: 'https://i.pximg.net/ugoira/1.zip',
        frames: [
            { file: '000000.jpg', delay: 100 },
            { file: '000001.jpg', delay: 60 },
        ],
    }

    /**
     * 构造两帧动图 ZIP。
     *
     * @returns ZIP 字节
     */
    function archive(): Buffer {
        return buildZip([
            { name: '000000.jpg', data: Buffer.from('frame-0'), method: 0 },
            { name: '000001.jpg', data: Buffer.from('frame-1'), method: 8 },
        ])
    }

    /**
     * 构造不联网的转换选项。
     *
     * @param overrides 覆盖字段
     * @returns 转换选项
     */
    function options(
        overrides: Partial<Parameters<typeof convertUgoira>[0]> = {},
    ): Parameters<typeof convertUgoira>[0] {
        return {
            dataDir,
            illustId: '42',
            client: { ugoiraMeta: async () => meta },
            fetchImpl: (async () =>
                new Response(new Uint8Array(archive()), { status: 200 })) as typeof fetch,
            ...overrides,
        }
    }

    it('命中 WebP 缓存时不发网络、不启动 ffmpeg', async () => {
        const paths = resolveUgoiraCachePaths(dataDir, '42')
        mkdirSync(paths.outputDir, { recursive: true })
        writeFileSync(paths.webpPath, 'RIFF-cached-webp')
        writeFileSync(`${paths.webpPath}.json`, JSON.stringify({ frameCount: 3, durationMs: 210 }))
        let clientCalls = 0
        let fetchCalls = 0
        let ffmpegCalls = 0

        const result = await convertUgoira(
            options({
                client: {
                    ugoiraMeta: async () => {
                        clientCalls += 1
                        throw new Error('不应请求元数据')
                    },
                },
                fetchImpl: (async () => {
                    fetchCalls += 1
                    throw new Error('不应下载 ZIP')
                }) as typeof fetch,
                runFfmpeg: async () => {
                    ffmpegCalls += 1
                },
            }),
        )

        expect(result).toEqual({
            key: `${paths.keyHash}.webp`,
            frameCount: 3,
            durationMs: 210,
            format: 'webp',
        })
        expect(clientCalls).toBe(0)
        expect(fetchCalls).toBe(0)
        expect(ffmpegCalls).toBe(0)
    })

    it('缓存文件为空时视为未命中', async () => {
        const paths = resolveUgoiraCachePaths(dataDir, '42')
        mkdirSync(paths.outputDir, { recursive: true })
        writeFileSync(paths.gifPath, '')
        let clientCalls = 0

        await expect(
            convertUgoira(
                options({
                    format: 'gif',
                    client: {
                        ugoiraMeta: async () => {
                            clientCalls += 1
                            throw new Error('空缓存不应命中')
                        },
                    },
                }),
            ),
        ).rejects.toThrow('空缓存不应命中')
        expect(clientCalls).toBe(1)
    })

    it('WebP 编码失败后回退 GIF，且不残留临时产物', async () => {
        const targets: string[] = []
        const runFfmpeg = async (args: readonly string[]): Promise<void> => {
            const target = args[args.length - 1] ?? ''
            targets.push(target)
            if (target.endsWith('.webp')) {
                throw new Error('libwebp 不可用')
            }
            writeFileSync(target, 'GIF89a')
        }

        const result = await convertUgoira(options({ runFfmpeg }))
        const paths = resolveUgoiraCachePaths(dataDir, '42')

        expect(result.format).toBe('gif')
        expect(result.key).toBe(`${paths.keyHash}.gif`)
        expect(targets[0]).toMatch(/\.webp$/)
        expect(targets[1]).toMatch(/\.gif$/)
        const files = readdirSync(paths.outputDir)
        expect(files).toContain(`${paths.keyHash}.gif`)
        expect(files.some((name) => name.endsWith('.webp'))).toBe(false)
        expect(files.some((name) => name.includes('.tmp'))).toBe(false)
    })

    it('两种格式都失败时清理临时文件', async () => {
        const runFfmpeg = async (args: readonly string[]): Promise<void> => {
            const target = args[args.length - 1] ?? ''
            writeFileSync(target, 'partial')
            throw new Error('编码失败')
        }

        await expect(convertUgoira(options({ runFfmpeg }))).rejects.toThrow('编码失败')
        const paths = resolveUgoiraCachePaths(dataDir, '42')
        const files = existsSync(paths.outputDir) ? readdirSync(paths.outputDir) : []
        expect(files).toEqual([])
    })

    it('取消信号中断转码且不留下产物', async () => {
        let receivedSignal: AbortSignal | undefined
        const runFfmpeg = (_args: readonly string[], signal?: AbortSignal): Promise<void> =>
            new Promise<void>((_resolve, reject) => {
                receivedSignal = signal
                const abort = (): void => {
                    const error = new Error('已取消')
                    error.name = 'AbortError'
                    reject(error)
                }
                if (signal?.aborted === true) {
                    abort()
                    return
                }
                signal?.addEventListener('abort', abort, { once: true })
            })
        const controller = new AbortController()
        const pending = convertUgoira(
            options({ format: 'webp', runFfmpeg, signal: controller.signal }),
        )
        // 等转码真正开始（ffmpeg 已拿到信号），再中断。
        await waitUntil(() => receivedSignal !== undefined)
        controller.abort()

        await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
        expect(receivedSignal?.aborted).toBe(true)
        const paths = resolveUgoiraCachePaths(dataDir, '42')
        const files = existsSync(paths.outputDir) ? readdirSync(paths.outputDir) : []
        expect(files).toEqual([])
    })

    it('已取消的信号在请求开始前就拒绝', async () => {
        const controller = new AbortController()
        controller.abort()
        let clientCalls = 0

        await expect(
            convertUgoira(
                options({
                    signal: controller.signal,
                    client: {
                        ugoiraMeta: async () => {
                            clientCalls += 1
                            return meta
                        },
                    },
                }),
            ),
        ).rejects.toMatchObject({ name: 'AbortError' })
        expect(clientCalls).toBe(0)
    })

    it('命中 GIF 缓存时不请求云端元数据、不下载 ZIP', async () => {
        const paths = resolveUgoiraCachePaths(dataDir, '42')
        mkdirSync(paths.outputDir, { recursive: true })
        writeFileSync(paths.gifPath, 'GIF89a-cached')
        writeFileSync(`${paths.gifPath}.json`, JSON.stringify({ frameCount: 5, durationMs: 320 }))
        let clientCalls = 0
        let fetchCalls = 0

        const result = await convertUgoira(
            options({
                format: 'gif',
                client: {
                    ugoiraMeta: async () => {
                        clientCalls += 1
                        throw new Error('不应请求元数据')
                    },
                },
                fetchImpl: (async () => {
                    fetchCalls += 1
                    throw new Error('不应下载 ZIP')
                }) as typeof fetch,
            }),
        )

        expect(result).toEqual({
            key: `${paths.keyHash}.gif`,
            frameCount: 5,
            durationMs: 320,
            format: 'gif',
        })
        expect(clientCalls).toBe(0)
        expect(fetchCalls).toBe(0)
    })
})
