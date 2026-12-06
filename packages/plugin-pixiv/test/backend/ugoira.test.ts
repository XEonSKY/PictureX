import { deflateRawSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { PixivClient } from '../../src/backend/client.ts'
import { extractZipEntries, getUgoiraMeta } from '../../src/backend/ugoira.ts'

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
