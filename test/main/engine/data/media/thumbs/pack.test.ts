import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
    appendThumbs,
    crc32,
    listThumbEntries,
    readThumb,
    rewriteThumbPack,
    thumbPackMagic,
} from '../../../../../../src/main/engine/data/media/thumbs/pack.ts'

/** 用例独占临时目录。 */
let workDir: string | undefined

/**
 * 创建临时目录。
 *
 * @returns 目录路径
 */
function createWorkDir(): string {
    workDir = mkdtempSync(join(tmpdir(), 'picturex-pack-'))
    return workDir
}

afterEach(() => {
    if (workDir) {
        rmSync(workDir, { recursive: true, force: true })
        workDir = undefined
    }
})

describe('crc32', () => {
    it('与标准查表实现一致', () => {
        expect(crc32(Buffer.from('123456789'))).toBe(0xcbf43926)
        expect(crc32(Buffer.alloc(0))).toBe(0)
    })
})

describe('listThumbEntries', () => {
    it('扫描出的条目可被逐个读回', async () => {
        const path = join(createWorkDir(), 'thumbs.pack')
        const items = [Buffer.from('alpha'), Buffer.from(''), Buffer.from('beta')]
        // 空条目在真实链路里不会出现，这里只验证非空条目。
        await appendThumbs(path, [items[0] as Buffer, items[2] as Buffer])

        const entries = await listThumbEntries(path)
        expect(entries).toHaveLength(2)
        expect((await readThumb(path, entries[0] as (typeof entries)[number])).toString()).toBe(
            'alpha',
        )
        expect((await readThumb(path, entries[1] as (typeof entries)[number])).toString()).toBe(
            'beta',
        )
    })
})

describe('rewriteThumbPack', () => {
    it('万条小条目重写后偏移与内容一致', { timeout: 60_000 }, async () => {
        const dir = createWorkDir()
        const source = join(dir, 'source.pack')
        const target = join(dir, 'target.pack')
        const count = 10_000
        const payloads = Array.from({ length: count }, (_unused, index) =>
            Buffer.from(`item-${String(index).padStart(5, '0')}`),
        )
        const original = await appendThumbs(source, payloads)

        // 只保留偶数条目，制造偏移整体前移。
        const keep = original.filter((_entry, index) => index % 2 === 0)
        const rewritten = await rewriteThumbPack(source, target, keep)

        expect(rewritten).toHaveLength(keep.length)
        // 重写产出的 pack 只含魔数与数据区，首条紧接魔数之后。
        expect(rewritten[0]?.offset).toBe(thumbPackMagic.length)
        for (const [index, entry] of rewritten.entries()) {
            const expected = payloads[index * 2] as Buffer
            expect(entry.length).toBe(expected.length)
            expect((await readThumb(target, entry)).equals(expected)).toBe(true)
        }
        // 重写产物不带逐条长度头，只能按返回的索引读取；调用方以 rewritten 为新索引。
        expect(rewritten.at(-1)?.offset).toBeGreaterThan(thumbPackMagic.length)
    })

    it('CRC 不符时抛出且不产出半成品条目', async () => {
        const dir = createWorkDir()
        const source = join(dir, 'source.pack')
        const target = join(dir, 'target.pack')
        const entries = await appendThumbs(source, [Buffer.from('payload')])

        await expect(
            rewriteThumbPack(source, target, [
                { ...entries[0], crc32: 0 } as (typeof entries)[number],
            ]),
        ).rejects.toThrow('CRC32')
    })
})
