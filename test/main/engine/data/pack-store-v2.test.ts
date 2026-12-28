import { appendFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openPackStoreV2 } from '../../../../src/main/data/pack-store/index.ts'

const dirs: string[] = []
afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('PackStore v2', () => {
    it('追加、读取、墓碑与重开后保持语义', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'picturex-pack-v2-'))
        dirs.push(dir)
        const base = join(dir, 'cache', 'demo')
        const store = await openPackStoreV2({ basePath: base, kind: 'tier' })
        await store.appendMany([
            { key: 'a', data: Buffer.from('alpha') },
            { key: 'b', data: Buffer.from('beta') },
        ])
        await store.append('a', Buffer.from('alpha2'))
        await store.delete('b')
        expect((await store.read('a'))?.toString()).toBe('alpha2')
        expect(await store.read('b')).toBeNull()
        await store.close()

        const reopened = await openPackStoreV2({ basePath: base, kind: 'tier' })
        expect((await reopened.read('a'))?.toString()).toBe('alpha2')
        expect(await reopened.read('b')).toBeNull()
        expect((await reopened.listLive()).map((item) => item.key)).toEqual(['a'])
        await reopened.close()
    })

    it('小段阈值触发滚动分段，读取跨段合并，压缩回收死字节与墓碑', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'picturex-pack-v2-segments-'))
        dirs.push(dir)
        const store = await openPackStoreV2({
            basePath: join(dir, 'demo'),
            kind: 'video',
            segmentMaxBytes: 280,
        })
        for (let index = 0; index < 6; index += 1) {
            await store.append(`key-${String(index)}`, Buffer.alloc(150, index))
        }
        const before = await store.stats()
        expect(before.segments).toBeGreaterThan(1)
        await store.delete('key-2')
        await store.delete('key-5')
        const compacted = await store.compact()
        expect(compacted.records).toBe(4)
        expect(compacted.bytesAfter).toBeLessThan(compacted.bytesBefore)
        expect(await store.read('key-2')).toBeNull()
        expect((await store.read('key-4'))?.[0]).toBe(4)
        expect((await store.stats()).tombstones).toBe(0)
        await store.close()
    })

    it('分块写与预分配参数化：小写块跨多条记录仍保持内容与偏移正确', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'picturex-pack-v2-chunked-'))
        dirs.push(dir)
        for (const preallocate of [true, false]) {
            const base = join(dir, preallocate ? 'pre' : 'grow')
            const store = await openPackStoreV2({
                basePath: base,
                kind: 'tier',
                segmentMaxBytes: 64 * 1024,
                writeChunkBytes: 64 * 1024,
                preallocate,
            })
            const items = Array.from({ length: 12 }, (_unused, index) => ({
                key: `k-${String(index)}`,
                data: Buffer.alloc(200 + index * 37, index),
            }))
            const appended = await store.appendMany(items)
            expect(appended.map((item) => item.length)).toEqual(
                items.map((item) => item.data.length),
            )
            const compacted = await store.compact()
            expect(compacted.records).toBe(items.length)
            await store.close()

            const reopened = await openPackStoreV2({
                basePath: base,
                kind: 'tier',
                verifyOnRead: true,
            })
            for (const item of items) {
                const bytes = await reopened.read(item.key)
                expect(bytes?.equals(item.data)).toBe(true)
            }
            await reopened.close()
        }
    })

    it('footer 损坏时从记录扫描恢复已写数据，尾部半截记录被忽略', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'picturex-pack-v2-recover-'))
        dirs.push(dir)
        const base = join(dir, 'demo')
        const store = await openPackStoreV2({ basePath: base, kind: 'pixiv' })
        await store.append('one', Buffer.from('payload-one'))
        await store.append('two', Buffer.from('payload-two'))
        await store.close()
        const segment = `${base}.0.seg`
        // 模拟崩溃：破坏 footer 尾部并追加半截记录。
        appendFileSync(segment, Buffer.from([1, 2, 3, 4, 5]))
        const reopened = await openPackStoreV2({ basePath: base, kind: 'pixiv' })
        expect((await reopened.read('one'))?.toString()).toBe('payload-one')
        expect((await reopened.read('two'))?.toString()).toBe('payload-two')
        await reopened.close()
    })
})
