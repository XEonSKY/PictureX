import { deflateRawSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { extractZipEntries } from '../../../../src/main/domain/pixiv/ugoira.ts'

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
 * 与 `ugoira.test.ts` 的夹具一致，但额外允许合并外部已压缩数据。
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

describe('Ugoira ZIP 解压上限', () => {
    it('条目数超过上限时抛出', () => {
        const data = Buffer.from('x')
        const entries = Array.from({ length: 201 }, (_unused, index) => ({
            name: `${String(index).padStart(6, '0')}.jpg`,
            data,
            method: 0 as const,
        }))
        expect(() => extractZipEntries(buildZip(entries))).toThrow('条目数量超过上限')
    })

    it('解压后总体积超过上限时抛出', () => {
        // 高压缩比样本：32MB 上限之内的单条内容，靠数量累加超过 256MB 总上限。
        const chunk = Buffer.alloc(30 * 1024 * 1024, 0x41)
        const entries = Array.from({ length: 10 }, (_unused, index) => ({
            name: `${String(index).padStart(6, '0')}.jpg`,
            data: chunk,
            method: 8 as const,
        }))
        const archive = buildZip(entries)
        // 压缩后 ZIP 本身很小，说明攻击面来自解压膨胀而非下载体积。
        expect(archive.length).toBeLessThan(256 * 1024 * 1024)
        expect(() => extractZipEntries(archive)).toThrow('解压后体积超过上限')
    })

    it('条目数恰好等于上限时正常解压', () => {
        const entries = Array.from({ length: 200 }, (_unused, index) => ({
            name: `${String(index).padStart(6, '0')}.jpg`,
            data: Buffer.from('ok'),
            method: 0 as const,
        }))
        expect(extractZipEntries(buildZip(entries))).toHaveLength(200)
    })
})
