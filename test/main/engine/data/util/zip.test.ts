import { describe, expect, it } from 'vitest'
import {
    createZip,
    crc32,
    readZipEntries,
    readZipEntry,
} from '../../../../../src/main/engine/data/util/zip.ts'

/**
 * 把文本编码成 UTF-8 字节。
 *
 * @param text 文本
 * @returns 字节
 */
function bytesOf(text: string): Uint8Array {
    return new TextEncoder().encode(text)
}

describe('最小 ZIP 写入器', () => {
    it('CRC32 与标准测试向量一致', () => {
        expect(crc32(bytesOf('123456789'))).toBe(0xcbf43926)
        expect(crc32(new Uint8Array())).toBe(0)
    })

    it('写入后能读回条目名、CRC 与内容', () => {
        const works = bytesOf(JSON.stringify({ works: 1 }))
        const readme = bytesOf('hello pixiv')
        const zip = createZip([
            { name: 'works.json', data: works },
            { name: 'README.txt', data: readme },
        ])
        const entries = readZipEntries(zip)
        expect(entries.map((entry) => entry.name)).toEqual(['works.json', 'README.txt'])
        expect(entries[0]!.crc32).toBe(crc32(works))
        expect(entries[0]!.size).toBe(works.byteLength)
        expect(entries[0]!.compressionMethod).toBe(0)
        expect(new TextDecoder().decode(readZipEntry(zip, entries[0]!))).toBe('{"works":1}')
        expect(new TextDecoder().decode(readZipEntry(zip, entries[1]!))).toBe('hello pixiv')
    })

    it('条目名保留 UTF-8 字符', () => {
        const zip = createZip([{ name: '作品/说明.txt', data: bytesOf('中文') }])
        const entries = readZipEntries(zip)
        expect(entries[0]!.name).toBe('作品/说明.txt')
    })

    it('EOCD 里的条目数与实际条目一致', () => {
        const zip = createZip([
            { name: 'a.json', data: bytesOf('a') },
            { name: 'b.json', data: bytesOf('b') },
            { name: 'c.json', data: bytesOf('c') },
        ])
        const eocd = zip.length - 22
        expect(zip.readUInt32LE(eocd)).toBe(0x06054b50)
        expect(zip.readUInt16LE(eocd + 10)).toBe(3)
    })

    it('损坏的字节被拒绝', () => {
        expect(() => readZipEntries(bytesOf('not a zip at all'))).toThrow(RangeError)
        const zip = createZip([{ name: 'a.json', data: bytesOf('a') }])
        const broken = Uint8Array.from(zip)
        broken[0] = 0
        expect(() => readZipEntry(broken, readZipEntries(zip)[0]!)).toThrow(RangeError)
    })
})
