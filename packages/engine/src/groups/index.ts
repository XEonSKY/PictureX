import type { AppDatabase } from '@picturex/core/db'

/**
 * 分组使用的资产行。
 */
export interface AssetGroupRow {
    /** 相册 ID */
    albumId: string
    /** 资产序号 */
    seq: number
    /** 8 位十六进制序号 */
    seqHex: string
    /** 全局资产 ID */
    globalId: string
    /** 媒体类型 */
    kind: string
    /** 原始宽 */
    width: number
    /** 原始高 */
    height: number
    /** 文件字节数 */
    size: number
    /** 文件 SHA-256，缺失为 null */
    sha256: string | null
    /** 感知哈希，缺失为 null */
    phash: string | null
    /** 拍摄时间 */
    takenAt: number | null
    /** 登记时间 */
    addedAt: number
}

/** 数据库原始资产行。 */
interface RawAssetRow {
    album_id: string
    seq: number
    seq_hex: string
    global_id: string
    kind: string
    width: number
    height: number
    size: number
    sha256: string | null
    phash: string | null
    taken_at: number | null
    added_at: number
}

/** 分组查询统一选取的列。 */
const groupColumns = `album_id, seq, seq_hex, global_id, kind, width, height, size, sha256, phash,
    taken_at, added_at`

/** 64 位感知哈希的十六进制格式。 */
const phashPattern = /^[0-9a-fA-F]{16}$/

/** 十六进制字符串格式。 */
const hexPattern = /^[0-9a-fA-F]+$/

/**
 * 映射数据库原始行为分组行。
 *
 * @param raw 数据库原始行
 * @returns 分组资产行
 */
function toGroupRow(raw: RawAssetRow): AssetGroupRow {
    return {
        albumId: raw.album_id,
        seq: raw.seq,
        seqHex: raw.seq_hex,
        globalId: raw.global_id,
        kind: raw.kind,
        width: raw.width,
        height: raw.height,
        size: raw.size,
        sha256: raw.sha256,
        phash: raw.phash,
        takenAt: raw.taken_at,
        addedAt: raw.added_at,
    }
}

/**
 * 计算两个等长十六进制字符串的汉明距离。
 *
 * @param a 第一个十六进制字符串
 * @param b 第二个十六进制字符串
 * @returns 不同二进制位的数量
 * @throws {RangeError} 两个字符串长度不一致时抛出
 * @throws {TypeError} 任一字符串为空或含非十六进制字符时抛出
 */
export function hammingDistanceHex(a: string, b: string): number {
    if (a.length !== b.length) {
        throw new RangeError('十六进制字符串长度不一致')
    }
    if (!hexPattern.test(a) || !hexPattern.test(b)) {
        throw new TypeError('无效的十六进制字符串')
    }
    let xor = BigInt(`0x${a}`) ^ BigInt(`0x${b}`)
    let distance = 0
    while (xor > 0n) {
        distance += Number(xor & 1n)
        xor >>= 1n
    }
    return distance
}

/**
 * 查找相册内 SHA-256 完全相同的重复资产分组。
 *
 * 排除已软删除与 SHA-256 为空的资产；组内按登记时间升序，组间按组大小降序。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @returns 重复分组，仅包含数量不少于 2 的组
 */
export function findDuplicateGroups(database: AppDatabase, albumId: string): AssetGroupRow[][] {
    const rows = database
        .prepare(
            `SELECT ${groupColumns} FROM assets
             WHERE album_id = ? AND deleted_at IS NULL AND sha256 IS NOT NULL AND sha256 <> ''
             ORDER BY added_at ASC, seq ASC`,
        )
        .all(albumId) as unknown as RawAssetRow[]

    const buckets = new Map<string, AssetGroupRow[]>()
    for (const raw of rows) {
        if (raw.sha256 === null) {
            continue
        }
        const bucket = buckets.get(raw.sha256)
        if (bucket) {
            bucket.push(toGroupRow(raw))
        } else {
            buckets.set(raw.sha256, [toGroupRow(raw)])
        }
    }

    const groups: AssetGroupRow[][] = []
    for (const bucket of buckets.values()) {
        if (bucket.length >= 2) {
            groups.push(bucket)
        }
    }
    groups.sort((left, right) => right.length - left.length)
    return groups
}

/**
 * 查找并查集根节点，同时压缩路径。
 *
 * @param parent 父节点数组
 * @param index 起始索引
 * @returns 根节点索引
 */
function findRoot(parent: number[], index: number): number {
    let root = index
    while (parent[root] !== root) {
        root = parent[root]!
    }
    let current = index
    while (parent[current] !== current) {
        const next = parent[current]!
        parent[current] = root
        current = next
    }
    return root
}

/** 16 位 popcount 查表。 */
const popcount16 = (() => {
    const table = new Uint8Array(65536)
    for (let value = 0; value < 65536; value += 1) {
        let bits = value
        bits = bits - ((bits >> 1) & 0x5555)
        bits = (bits & 0x3333) + ((bits >> 2) & 0x3333)
        bits = (bits + (bits >> 4)) & 0x0f0f
        table[value] = (bits * 0x0101) >> 8
    }
    return table
})()

/**
 * 把 64 位十六进制哈希解析成 hi/lo 两个 32 位整数。
 *
 * @param hex 16 位十六进制哈希
 * @returns hi/lo
 */
function parseHash(hex: string): { hi: number; lo: number } {
    return {
        hi: Number.parseInt(hex.slice(0, 8), 16) >>> 0,
        lo: Number.parseInt(hex.slice(8), 16) >>> 0,
    }
}

/**
 * 计算两个已解析哈希的汉明距离。
 *
 * @param left 左哈希
 * @param right 右哈希
 * @returns 距离
 */
function hashDistance(left: { hi: number; lo: number }, right: { hi: number; lo: number }): number {
    const hi = (left.hi ^ right.hi) >>> 0
    const lo = (left.lo ^ right.lo) >>> 0
    return (
        popcount16[hi & 0xffff]! +
        popcount16[(hi >>> 16) & 0xffff]! +
        popcount16[lo & 0xffff]! +
        popcount16[(lo >>> 16) & 0xffff]!
    )
}

/**
 * 取 64 位哈希中第 index 个 6 位分段（共 11 段，最后一段 4 位）。
 *
 * @param hash 哈希
 * @param index 分段下标
 * @returns 分段值
 */
function hashChunk(hash: { hi: number; lo: number }, index: number): number {
    const bit = index * 6
    if (bit < 32) {
        return (hash.hi >>> bit) & 0x3f
    }
    return (hash.lo >>> (bit - 32)) & 0x3f
}

/** 相似分组缓存：键为相册 + 阈值，签名为资产数与最大序号。 */
const similarCache = new Map<string, { signature: string; groups: AssetGroupRow[][] }>()

/**
 * 查找相册内感知哈希相似的资产分组。
 *
 * 仅读取非空且合法的 64 位十六进制 phash，汉明距离不超过阈值的资产通过并查集连通；
 * 组内按登记时间升序，仅返回数量不少于 2 的组。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param maxDistance 允许的最大汉明距离，默认 10
 * @returns 相似分组
 * @throws {RangeError} 阈值不是非负整数时抛出
 */
export function findSimilarGroups(
    database: AppDatabase,
    albumId: string,
    maxDistance = 10,
): AssetGroupRow[][] {
    if (!Number.isInteger(maxDistance) || maxDistance < 0) {
        throw new RangeError('汉明距离阈值必须是非负整数')
    }

    const rows = database
        .prepare(
            `SELECT ${groupColumns} FROM assets
             WHERE album_id = ? AND deleted_at IS NULL AND phash IS NOT NULL AND phash <> ''
             ORDER BY added_at ASC, seq ASC`,
        )
        .all(albumId) as unknown as RawAssetRow[]

    const candidates: { row: AssetGroupRow; hash: string }[] = []
    for (const raw of rows) {
        if (raw.phash !== null && phashPattern.test(raw.phash)) {
            candidates.push({ row: toGroupRow(raw), hash: raw.phash })
        }
    }

    const signatureRow = database
        .prepare(
            `SELECT COUNT(*) AS total, COALESCE(MAX(seq), 0) AS max_seq FROM assets
             WHERE album_id = ? AND deleted_at IS NULL AND phash IS NOT NULL AND phash <> ''`,
        )
        .get(albumId) as { total: number; max_seq: number }
    const signature = `${String(signatureRow.total)}:${String(signatureRow.max_seq)}`
    const cacheKey = `${albumId}:${String(maxDistance)}`
    const cached = similarCache.get(cacheKey)
    if (cached?.signature === signature) {
        return cached.groups
    }

    const parsed = candidates.map((candidate) => parseHash(candidate.hash))
    const parent = candidates.map((_, index) => index)
    const total = candidates.length
    // 鸽巢原理：两个 64 位哈希距离 ≤ d 时，把哈希切成 d+1 段必有一段完全相同。
    // 先按分段建索引，只比较同桶候选，避免 8000 张图的 3800 万次全量两两比较。
    if (maxDistance <= 10) {
        const chunkCount = maxDistance + 1
        const buckets = new Map<string, number[]>()
        for (let index = 0; index < total; index += 1) {
            const hash = parsed[index]!
            for (let chunk = 0; chunk < chunkCount; chunk += 1) {
                const key = `${String(chunk)}:${String(hashChunk(hash, chunk))}`
                const bucket = buckets.get(key)
                if (bucket) {
                    bucket.push(index)
                } else {
                    buckets.set(key, [index])
                }
            }
        }
        // 同一对候选可能在多个分段桶里重复出现；并查集本身幂等，不必再维护巨大的去重 Set。
        for (const bucket of buckets.values()) {
            for (let leftIndex = 0; leftIndex < bucket.length; leftIndex += 1) {
                const left = bucket[leftIndex]!
                for (let rightIndex = leftIndex + 1; rightIndex < bucket.length; rightIndex += 1) {
                    const right = bucket[rightIndex]!
                    if (hashDistance(parsed[left]!, parsed[right]!) > maxDistance) {
                        continue
                    }
                    const leftRoot = findRoot(parent, left)
                    const rightRoot = findRoot(parent, right)
                    if (leftRoot !== rightRoot) {
                        parent[rightRoot] = leftRoot
                    }
                }
            }
        }
    } else {
        for (let left = 0; left < total; left += 1) {
            for (let right = left + 1; right < total; right += 1) {
                if (hashDistance(parsed[left]!, parsed[right]!) > maxDistance) {
                    continue
                }
                const leftRoot = findRoot(parent, left)
                const rightRoot = findRoot(parent, right)
                if (leftRoot !== rightRoot) {
                    parent[rightRoot] = leftRoot
                }
            }
        }
    }

    const buckets = new Map<number, AssetGroupRow[]>()
    candidates.forEach((candidate, index) => {
        const root = findRoot(parent, index)
        const bucket = buckets.get(root)
        if (bucket) {
            bucket.push(candidate.row)
        } else {
            buckets.set(root, [candidate.row])
        }
    })

    const groups: AssetGroupRow[][] = []
    for (const bucket of buckets.values()) {
        if (bucket.length >= 2) {
            groups.push(bucket)
        }
    }
    similarCache.set(cacheKey, { signature, groups })
    return groups
}

/**
 * 清理重复分组：保留指定资产，软删除组内其余资产。
 * 仅更新 `deleted_at` 为空的资产，保留资产不会被删除。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param seqs 分组内全部资产序号
 * @param keepSeq 需要保留的资产序号
 * @param now 删除时间，默认当前时间
 * @returns 受影响（被软删除）的行数
 * @throws {RangeError} keepSeq 不属于 seqs 时抛出
 */
export function cleanupDuplicateGroup(
    database: AppDatabase,
    albumId: string,
    seqs: number[],
    keepSeq: number,
    now: number = Date.now(),
): number {
    if (!seqs.includes(keepSeq)) {
        throw new RangeError('保留资产必须属于待清理分组')
    }
    const targets = [...new Set(seqs)].filter((seq) => seq !== keepSeq)
    if (targets.length === 0) {
        return 0
    }
    const placeholders = targets.map(() => '?').join(', ')
    const result = database
        .prepare(
            `UPDATE assets SET deleted_at = ?
             WHERE album_id = ? AND deleted_at IS NULL AND seq IN (${placeholders})`,
        )
        .run(now, albumId, ...targets)
    return Number(result.changes)
}

/**
 * 写入资产的感知哈希。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param seq 资产序号
 * @param phash 64 位十六进制感知哈希
 * @returns 无
 */
export function setAssetPhash(
    database: AppDatabase,
    albumId: string,
    seq: number,
    phash: string,
): void {
    database
        .prepare('UPDATE assets SET phash = ? WHERE album_id = ? AND seq = ?')
        .run(phash, albumId, seq)
}
