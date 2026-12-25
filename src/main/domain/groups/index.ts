import type { AppDatabase } from '../../data/database'
import { fromUnixSeconds, toUnixSeconds } from '../../data/util/time'

/**
 * 分组使用的资产行。
 */
interface AssetGroupRow {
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
        takenAt: raw.taken_at === null ? null : fromUnixSeconds(raw.taken_at),
        addedAt: fromUnixSeconds(raw.added_at),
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

/** 单组最多归入的资产数：相似组用于清理，过大的组既无意义也会撑爆响应。 */
const MAX_GROUP_SIZE = 12

/** 单次最多返回的分组数；其余分组本次不展示，避免一次传输几十兆数据。 */
const MAX_GROUP_COUNT = 300

/** 触发提前收尾的已发现分组数：给按大小排序留出余量，又不至于把整库算完。 */
const EARLY_STOP_GROUPS = MAX_GROUP_COUNT * 3

/** 相似分组允许的最大汉明距离；更大阈值会让候选桶数量爆炸，按上限截断。 */
const MAX_SIMILAR_DISTANCE = 7

/** 资产分组结果：分组、命中总数与是否只返回了一部分。 */
export interface AssetGroupPage {
    /** 已返回的分组 */
    readonly groups: AssetGroupRow[][]
    /** 命中分组总数（可能大于返回数） */
    readonly total: number
    /** 是否因为数量上限只返回了一部分 */
    readonly truncated: boolean
}

/**
 * 生成重复检测用的分组键。
 *
 * 优先用感知哈希：导入阶段按内容去重，同一相册里几乎不会留下字节完全相同的文件，
 * 而重编码、缩放后的同一张图感知哈希仍然相同，才是用户真正想清理的「重复」。
 * 感知哈希缺失时退回 SHA-256；两者都没有的资产不参与分组。
 *
 * @param raw 数据库原始行
 * @returns 分组键；无法分组时为 null
 */
function duplicateKey(raw: RawAssetRow): string | null {
    if (raw.phash !== null && phashPattern.test(raw.phash)) {
        return `p:${raw.phash.toLowerCase()}`
    }
    if (raw.sha256 !== null && raw.sha256 !== '') {
        return `s:${raw.sha256}`
    }
    return null
}

/** 重复分组缓存：键为相册，签名为资产数、最大序号与总字节数。 */
const duplicateCache = new Map<string, { signature: string; page: AssetGroupPage }>()

/**
 * 查找相册内的重复资产分组。
 *
 * 以感知哈希相同为首选判据，缺失时退回 SHA-256；排除已软删除的资产。
 * 组内按登记时间升序，组间按组大小降序，最多返回 {@link MAX_GROUP_COUNT} 组。
 * 结果按资产签名缓存：重复打开同一相册不再重读整表，资产增删或替换后签名变化自动失效。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @returns 重复分组结果
 */
export function findDuplicateGroups(database: AppDatabase, albumId: string): AssetGroupPage {
    const signatureRow = database
        .prepare(
            `SELECT COUNT(*) AS total, COALESCE(MAX(seq), 0) AS max_seq,
                COALESCE(SUM(size), 0) AS sum_size
             FROM assets
             WHERE album_id = ? AND deleted_at IS NULL
               AND ((phash IS NOT NULL AND phash <> '') OR (sha256 IS NOT NULL AND sha256 <> ''))`,
        )
        .get(albumId) as { total: number; max_seq: number; sum_size: number } | undefined
    const signature = `${String(signatureRow?.total ?? 0)}:${String(signatureRow?.max_seq ?? 0)}:${String(signatureRow?.sum_size ?? 0)}`
    const cached = duplicateCache.get(albumId)
    if (cached?.signature === signature) {
        return cached.page
    }

    const rows = database
        .prepare(
            `SELECT ${groupColumns} FROM assets
             WHERE album_id = ? AND deleted_at IS NULL
               AND ((phash IS NOT NULL AND phash <> '') OR (sha256 IS NOT NULL AND sha256 <> ''))
             ORDER BY added_at ASC, seq ASC`,
        )
        .all(albumId) as unknown as RawAssetRow[]

    const buckets = new Map<string, AssetGroupRow[]>()
    for (const raw of rows) {
        const key = duplicateKey(raw)
        if (key === null) {
            continue
        }
        const bucket = buckets.get(key)
        if (bucket) {
            bucket.push(toGroupRow(raw))
        } else {
            buckets.set(key, [toGroupRow(raw)])
        }
    }

    const groups: AssetGroupRow[][] = []
    for (const bucket of buckets.values()) {
        if (bucket.length >= 2) {
            groups.push(bucket.slice(0, MAX_GROUP_SIZE))
        }
    }
    groups.sort((left, right) => right.length - left.length)
    const page: AssetGroupPage = {
        groups: groups.slice(0, MAX_GROUP_COUNT),
        total: groups.length,
        truncated: groups.length > MAX_GROUP_COUNT,
    }
    rememberDuplicatePage(albumId, signature, page)
    return page
}

/**
 * 写入重复分组缓存，并淘汰最早的一册。
 *
 * @param albumId 相册 ID
 * @param signature 资产签名
 * @param page 分组结果
 * @returns 无
 */
function rememberDuplicatePage(albumId: string, signature: string, page: AssetGroupPage): void {
    duplicateCache.delete(albumId)
    duplicateCache.set(albumId, { signature, page })
    // 只保留最近 4 册：每册最多 300 组，缓存整体占用可控。
    while (duplicateCache.size > 4) {
        const oldest = duplicateCache.keys().next().value
        if (oldest === undefined) {
            break
        }
        duplicateCache.delete(oldest)
    }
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
function hashDistance(left: HashPair, right: HashPair): number {
    const hi = (left.hi ^ right.hi) >>> 0
    const lo = (left.lo ^ right.lo) >>> 0
    return (
        popcount16[hi & 0xffff]! +
        popcount16[(hi >>> 16) & 0xffff]! +
        popcount16[lo & 0xffff]! +
        popcount16[(lo >>> 16) & 0xffff]!
    )
}

/** 已解析的 64 位哈希。 */
interface HashPair {
    /** 高 32 位 */
    readonly hi: number
    /** 低 32 位 */
    readonly lo: number
}

/**
 * 取哈希中第 index 个 bits 位分段。
 *
 * 分段故意不保证整除 64：分段只用于缩小候选集，鸽巢原理不要求覆盖全部比特。
 *
 * @param hash 哈希
 * @param index 分段下标
 * @param bits 每段位数
 * @returns 分段值
 */
function hashChunkOf(hash: HashPair, index: number, bits: number): number {
    const bit = index * bits
    const mask = bits >= 32 ? 0xffffffff : (1 << bits) - 1
    if (bit < 32) {
        return (hash.hi >>> bit) & mask
    }
    return (hash.lo >>> (bit - 32)) & mask
}

/**
 * 让出一次事件循环。
 *
 * 大相册的相似扫描可能持续数秒；定期让出后，照片列表、缩略图等请求不会被堵住。
 *
 * @returns 让出完成后兑现
 */
function yieldToEventLoop(): Promise<void> {
    return new Promise((resolve) => {
        setTimeout(resolve, 0)
    })
}

/** 相似分组缓存：键为相册 + 阈值，签名为资产数与最大序号。 */
const similarCache = new Map<string, { signature: string; page: AssetGroupPage }>()

/** 相似扫描候选。 */
interface SimilarCandidate {
    /** 分组行 */
    readonly row: AssetGroupRow
    /** 解析后的哈希 */
    readonly hash: HashPair
}

/**
 * 按精确哈希聚合相似候选。
 *
 * 距离阈值为 0 时不必逐对比较，直接按哈希分桶即可。
 *
 * @param candidates 候选
 * @returns 分组结果
 */
function clusterExact(candidates: readonly SimilarCandidate[]): AssetGroupPage {
    const buckets = new Map<string, AssetGroupRow[]>()
    for (const candidate of candidates) {
        const key = `${String(candidate.hash.hi)}:${String(candidate.hash.lo)}`
        const bucket = buckets.get(key)
        if (bucket) {
            bucket.push(candidate.row)
        } else {
            buckets.set(key, [candidate.row])
        }
    }
    const groups: AssetGroupRow[][] = []
    for (const bucket of buckets.values()) {
        if (bucket.length >= 2) {
            groups.push(bucket.slice(0, MAX_GROUP_SIZE))
        }
    }
    groups.sort((left, right) => right.length - left.length)
    return {
        groups: groups.slice(0, MAX_GROUP_COUNT),
        total: groups.length,
        truncated: groups.length > MAX_GROUP_COUNT,
    }
}

/**
 * 按汉明距离把相似候选聚成「代表 + 成员」的星形分组。
 *
 * 只与已存在的分组代表比较：并查集会因 A≈B、B≈C 把整库串成几十万张的超大组，
 * 星形分组保证组内每张都与代表足够接近，结果可直接用于清理。
 * 鸽巢原理把 64 位哈希切成 distance + 1 段，距离不超过阈值的两张图必有一段完全相同，
 * 因此只比较同段桶内的代表，避免全量两两比较。
 *
 * @param candidates 候选
 * @param distance 最大汉明距离（1–7）
 * @returns 分组结果
 */
async function clusterNear(
    candidates: readonly SimilarCandidate[],
    distance: number,
): Promise<AssetGroupPage> {
    const bits = Math.max(1, Math.floor(64 / (distance + 1)))
    const chunkCount = distance + 1
    const keyBase = 2 ** bits
    /** 段桶：键为「段下标 × 段基数 + 段值」，值为代表下标。 */
    const buckets = new Map<number, number[]>()
    /** 代表哈希。 */
    const repHi: number[] = []
    const repLo: number[] = []
    /** 代表的成员下标；命中前为 null，命中后才分配数组。 */
    const repMembers: (number[] | null)[] = []
    /** 本项已比较过的代表，避免同一对在多个段桶里重复计算。 */
    const seen = new Int32Array(candidates.length).fill(-1)
    let matchedGroups = 0
    let truncated = false

    for (let index = 0; index < candidates.length; index += 1) {
        const candidate = candidates[index]!
        const hash = candidate.hash
        let target = -1
        for (let chunk = 0; chunk < chunkCount; chunk += 1) {
            const bucket = buckets.get(chunk * keyBase + hashChunkOf(hash, chunk, bits))
            if (!bucket) {
                continue
            }
            for (const rep of bucket) {
                if (seen[rep] === index) {
                    continue
                }
                seen[rep] = index
                const members = repMembers[rep] ?? null
                if (members !== null && members.length >= MAX_GROUP_SIZE) {
                    continue
                }
                if (hashDistance(hash, { hi: repHi[rep]!, lo: repLo[rep]! }) > distance) {
                    continue
                }
                target = rep
                break
            }
            if (target >= 0) {
                break
            }
        }
        if (target >= 0) {
            const members = repMembers[target] ?? null
            if (members === null) {
                repMembers[target] = [target, index]
                matchedGroups += 1
            } else {
                members.push(index)
            }
            if (matchedGroups >= EARLY_STOP_GROUPS) {
                truncated = true
                break
            }
            continue
        }
        const rep = repHi.length
        repHi.push(hash.hi)
        repLo.push(hash.lo)
        repMembers.push(null)
        for (let chunk = 0; chunk < chunkCount; chunk += 1) {
            const key = chunk * keyBase + hashChunkOf(hash, chunk, bits)
            const bucket = buckets.get(key)
            if (bucket) {
                bucket.push(rep)
            } else {
                buckets.set(key, [rep])
            }
        }
        // 每扫描一段就喘口气：几万张图的相册也不会把引擎的事件循环整段占死。
        if ((index & 0x3ff) === 0 && index > 0) {
            await yieldToEventLoop()
        }
    }

    const groups: AssetGroupRow[][] = []
    for (const members of repMembers) {
        if (members === null || members.length < 2) {
            continue
        }
        groups.push(members.map((member) => candidates[member]!.row))
    }
    groups.sort((left, right) => right.length - left.length)
    const total = groups.length
    return {
        groups: groups.slice(0, MAX_GROUP_COUNT),
        total,
        truncated: truncated || total > MAX_GROUP_COUNT,
    }
}

/**
 * 查找相册内感知哈希相似的资产分组。
 *
 * 仅读取非空且合法的 64 位十六进制 phash；按登记时间顺序扫描，每张图归入第一个
 * 距离不超过阈值的分组代表。分组上限见 {@link MAX_GROUP_SIZE} 与 {@link MAX_GROUP_COUNT}，
 * 超过后提前收尾并标记 truncated。结果按相册签名缓存，重复打开不再重算。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param maxDistance 允许的最大汉明距离，默认 6；超过 {@link MAX_SIMILAR_DISTANCE} 时按上限截断
 * @returns 相似分组结果
 * @throws {RangeError} 阈值不是非负整数时抛出
 */
export async function findSimilarGroups(
    database: AppDatabase,
    albumId: string,
    maxDistance = 6,
): Promise<AssetGroupPage> {
    if (!Number.isInteger(maxDistance) || maxDistance < 0) {
        throw new RangeError('汉明距离阈值必须是非负整数')
    }
    const distance = Math.min(MAX_SIMILAR_DISTANCE, maxDistance)

    // 先算轻量签名再决定是否加载全部 phash：命中缓存时不扫描、不解析任何行。
    // 签名同时纳入总行数与 phash 总长度，删除/新增/重写哈希都能让缓存失效。
    const signatureRow = database
        .prepare(
            `SELECT COUNT(*) AS all_rows,
                    COALESCE(SUM(CASE WHEN deleted_at IS NULL AND phash IS NOT NULL AND phash <> ''
                        THEN 1 ELSE 0 END), 0) AS total,
                    COALESCE(MAX(CASE WHEN deleted_at IS NULL AND phash IS NOT NULL AND phash <> ''
                        THEN seq ELSE 0 END), 0) AS max_seq,
                    COALESCE(SUM(CASE WHEN deleted_at IS NULL THEN COALESCE(length(phash), 0)
                        ELSE 0 END), 0) AS hash_bytes
             FROM assets WHERE album_id = ?`,
        )
        .get(albumId) as { all_rows: number; total: number; max_seq: number; hash_bytes: number }
    const signature = `${String(signatureRow.all_rows)}:${String(signatureRow.total)}:${String(
        signatureRow.max_seq,
    )}:${String(signatureRow.hash_bytes)}:${String(distance)}`
    const cacheKey = `${albumId}:${String(distance)}`
    const cached = similarCache.get(cacheKey)
    if (cached?.signature === signature) {
        return cached.page
    }

    const rows = database
        .prepare(
            `SELECT ${groupColumns} FROM assets
             WHERE album_id = ? AND deleted_at IS NULL AND phash IS NOT NULL AND phash <> ''
             ORDER BY added_at ASC, seq ASC`,
        )
        .all(albumId) as unknown as RawAssetRow[]

    const candidates: SimilarCandidate[] = []
    for (const raw of rows) {
        if (raw.phash !== null && phashPattern.test(raw.phash)) {
            candidates.push({ row: toGroupRow(raw), hash: parseHash(raw.phash) })
        }
    }

    const page = distance === 0 ? clusterExact(candidates) : await clusterNear(candidates, distance)
    similarCache.set(cacheKey, { signature, page })
    // 相似结果比重复结果大：只保留最近 8 组（相册 × 阈值）缓存。
    while (similarCache.size > 8) {
        const oldest = similarCache.keys().next().value
        if (oldest === undefined) {
            break
        }
        similarCache.delete(oldest)
    }
    return page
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
        .run(toUnixSeconds(now), albumId, ...targets)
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
