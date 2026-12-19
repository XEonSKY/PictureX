import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openAppDatabase, type AppDatabase } from '../../../../src/main/engine/data/database'
import {
    cleanupDuplicateGroup,
    findDuplicateGroups,
    findSimilarGroups,
    hammingDistanceHex,
    setAssetPhash,
} from '../../../../src/main/engine/groups/index.ts'

const albumId = '0a1b2c3d4e5f'
const machineId = '00000001'

let workDir: string | undefined
let database: AppDatabase | undefined

/** 资产插入参数。 */
interface AssetSeed {
    /** 资产序号 */
    seq: number
    /** 文件 SHA-256 */
    sha256?: string | null
    /** 感知哈希 */
    phash?: string | null
    /** 登记时间 */
    addedAt?: number
    /** 软删除时间 */
    deletedAt?: number | null
    /** 文件字节数 */
    size?: number
}

/**
 * 创建临时数据库。
 *
 * @returns 数据库
 */
function setup(): AppDatabase {
    workDir = mkdtempSync(join(tmpdir(), 'picturex-groups-'))
    database = openAppDatabase(join(workDir, 'app.db'))
    return database
}

/**
 * 插入一条测试资产。
 *
 * @param db 数据库
 * @param seed 插入参数
 * @returns 无
 */
function insertAsset(db: AppDatabase, seed: AssetSeed): void {
    const seqHex = seed.seq.toString(16).padStart(8, '0')
    db.prepare(
        `INSERT INTO assets (album_id, seq, seq_hex, origin_device, global_id, storage_key,
            filename, ext, mime, kind, size, width, height, sha256, phash, added_at, deleted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
        albumId,
        seed.seq,
        seqHex,
        machineId,
        `${machineId}-${albumId}-${seqHex}`,
        `${seqHex.slice(0, 4)}/${seqHex}.jpg`,
        `${seqHex}.jpg`,
        'jpg',
        'image/jpeg',
        'image',
        seed.size ?? 1024,
        4000,
        3000,
        seed.sha256 ?? null,
        seed.phash ?? null,
        seed.addedAt ?? seed.seq,
        seed.deletedAt ?? null,
    )
}

afterEach(() => {
    database?.close()
    database = undefined
    if (workDir) {
        rmSync(workDir, { recursive: true, force: true })
        workDir = undefined
    }
})

describe('重复与相似分组', () => {
    it('按 SHA-256 聚合未删除资产并按组大小排序', () => {
        const db = setup()
        const sha = 'a'.repeat(64)
        const otherSha = 'b'.repeat(64)
        insertAsset(db, { seq: 3, sha256: sha, addedAt: 30 })
        insertAsset(db, { seq: 1, sha256: sha, addedAt: 10 })
        insertAsset(db, { seq: 2, sha256: sha, addedAt: 20 })
        insertAsset(db, { seq: 4, sha256: otherSha, addedAt: 40 })
        insertAsset(db, { seq: 5, sha256: otherSha, addedAt: 50 })
        insertAsset(db, { seq: 6, sha256: sha, addedAt: 60, deletedAt: 70 })
        insertAsset(db, { seq: 7, sha256: null, addedAt: 70 })

        const result = findDuplicateGroups(db, albumId)

        expect(result.total).toBe(2)
        expect(result.truncated).toBe(false)
        expect(result.groups).toHaveLength(2)
        expect(result.groups[0]!.map((row) => row.seq)).toEqual([1, 2, 3])
        expect(result.groups[1]!.map((row) => row.seq)).toEqual([4, 5])
        expect(result.groups[0]![0]!.seqHex).toBe('00000001')
        expect(result.groups[0]![0]!.globalId).toBe(`${machineId}-${albumId}-00000001`)
        expect(result.groups[0]![0]!.size).toBe(1024)
        expect(result.groups[0]![0]!.sha256).toBe(sha)
    })

    it('清理时保留指定资产并软删除其余资产', () => {
        const db = setup()
        const sha = 'c'.repeat(64)
        insertAsset(db, { seq: 1, sha256: sha, addedAt: 10 })
        insertAsset(db, { seq: 2, sha256: sha, addedAt: 20 })
        insertAsset(db, { seq: 3, sha256: sha, addedAt: 30 })

        expect(cleanupDuplicateGroup(db, albumId, [1, 2, 3], 2, 12345)).toBe(2)

        const rows = db
            .prepare('SELECT seq, deleted_at FROM assets WHERE album_id = ? ORDER BY seq')
            .all(albumId) as { seq: number; deleted_at: number | null }[]
        expect(rows).toEqual([
            { seq: 1, deleted_at: 12345 },
            { seq: 2, deleted_at: null },
            { seq: 3, deleted_at: 12345 },
        ])
        expect(findDuplicateGroups(db, albumId).groups).toHaveLength(0)
        expect(cleanupDuplicateGroup(db, albumId, [1, 2, 3], 2, 67890)).toBe(0)
        expect(() => cleanupDuplicateGroup(db, albumId, [1, 2, 3], 9)).toThrow(RangeError)
    })

    it('按代表哈希聚合相似资产并排除已删除与空 phash', async () => {
        const db = setup()
        insertAsset(db, { seq: 1, phash: '0000000000000000', addedAt: 10 })
        insertAsset(db, { seq: 2, phash: '000000000000000f', addedAt: 20 })
        insertAsset(db, { seq: 3, phash: '00000000000000ff', addedAt: 30 })
        insertAsset(db, { seq: 4, phash: 'ffffffffffffffff', addedAt: 40 })
        insertAsset(db, { seq: 5, phash: null, addedAt: 50 })
        insertAsset(db, { seq: 6, phash: '0000000000000000', addedAt: 60, deletedAt: 70 })

        const result = await findSimilarGroups(db, albumId, 4)

        expect(result.total).toBe(1)
        expect(result.groups).toHaveLength(1)
        // 3 号与 1 号距离 8、与代表 1 号仍超阈值：只按代表聚合，不做链式传递。
        expect(result.groups[0]!.map((row) => row.seq)).toEqual([1, 2])
        await expect(findSimilarGroups(db, albumId, 0)).resolves.toMatchObject({ total: 0 })
        await expect(findSimilarGroups(db, albumId, -1)).rejects.toThrow(RangeError)
    })

    it('写入 phash 后可参与相似分组', async () => {
        const db = setup()
        insertAsset(db, { seq: 1 })
        insertAsset(db, { seq: 2 })

        setAssetPhash(db, albumId, 1, 'abcdef0123456789')
        setAssetPhash(db, albumId, 2, 'abcdef0123456789')

        const groups = (await findSimilarGroups(db, albumId, 0)).groups
        expect(groups).toHaveLength(1)
        expect(groups[0]!.map((row) => row.phash)).toEqual(['abcdef0123456789', 'abcdef0123456789'])
    })

    it('感知哈希相同但字节不同的资产也算重复', () => {
        const db = setup()
        insertAsset(db, { seq: 1, sha256: 'a'.repeat(64), phash: '0000000000000000', addedAt: 10 })
        insertAsset(db, { seq: 2, sha256: 'b'.repeat(64), phash: '0000000000000000', addedAt: 20 })
        insertAsset(db, { seq: 3, sha256: 'c'.repeat(64), phash: 'ffffffffffffffff', addedAt: 30 })

        const result = findDuplicateGroups(db, albumId)

        expect(result.total).toBe(1)
        expect(result.groups[0]!.map((row) => row.seq)).toEqual([1, 2])
    })

    it('相似分组不因链式相似把整库串成超大组', async () => {
        const db = setup()
        insertAsset(db, { seq: 1, phash: '0000000000000000', addedAt: 10 })
        insertAsset(db, { seq: 2, phash: '0000000000000001', addedAt: 20 })
        insertAsset(db, { seq: 3, phash: '0000000000000003', addedAt: 30 })

        const result = await findSimilarGroups(db, albumId, 1)

        expect(result.groups.map((group) => group.map((row) => row.seq))).toEqual([[1, 2]])
    })

    it('相似分组单组最多 12 张，超出后另起一组', async () => {
        const db = setup()
        for (let seq = 1; seq <= 15; seq += 1) {
            insertAsset(db, { seq, phash: '0000000000000000', addedAt: seq })
        }

        const result = await findSimilarGroups(db, albumId, 1)

        expect(result.groups.map((group) => group.length)).toEqual([12, 3])
    })

    it('计算汉明距离并校验输入', () => {
        expect(hammingDistanceHex('ff', '00')).toBe(8)
        expect(hammingDistanceHex('ABCD', 'abcd')).toBe(0)
        expect(hammingDistanceHex('0000000000000000', 'ffffffffffffffff')).toBe(64)
        expect(() => hammingDistanceHex('ff', 'fff')).toThrow(RangeError)
        expect(() => hammingDistanceHex('zz', '00')).toThrow(TypeError)
        expect(() => hammingDistanceHex('', '')).toThrow(TypeError)
    })
})
