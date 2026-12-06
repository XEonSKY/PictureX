import { createHash } from 'node:crypto'
import {
    appendFileSync,
    closeSync,
    existsSync,
    mkdirSync,
    openSync,
    readSync,
    readdirSync,
    statSync,
    writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import type { HlcTuple } from './hlc'

/** 日志操作类型。 */
type JournalOp = 'set' | 'delete'

/** 单条日志记录。 */
export interface JournalRecordInput {
    /** 记录产生时的 HLC */
    readonly hlc: HlcTuple
    /** 操作类型 */
    readonly op: JournalOp
    /** 实体名，如 asset、asset_field、asset_tag */
    readonly entity: string
    /** 实体键路径 */
    readonly key: readonly string[]
    /** 单值写入时的值 */
    readonly value?: unknown
    /** 多字段写入时的字段集合 */
    readonly fields?: Record<string, unknown>
}

/** 日志段头。 */
interface JournalHeader {
    readonly type: 'header'
    readonly version: 1
    readonly device: string
    readonly segment: number
    readonly createdAt: number
}

/** 日志段尾。 */
export interface JournalFooter {
    readonly type: 'footer'
    readonly count: number
    readonly sha256: string
}

/** 解析后的日志段。 */
export interface JournalSegment {
    /** 段文件路径 */
    readonly path: string
    /** 设备 ID */
    readonly device: string
    /** 段号 */
    readonly segment: number
    /** 段头 */
    readonly header: JournalHeader | null
    /** 有效记录 */
    readonly records: JournalRecordInput[]
    /** 段尾，未封段时为 null */
    readonly footer: JournalFooter | null
    /** 校验失败原因，正常时为 null */
    readonly corruptReason: string | null
}

/** 日志段文件信息；只读目录得到，不解析内容。 */
export interface JournalSegmentInfo {
    /** 段文件路径 */
    readonly path: string
    /** 设备 ID */
    readonly device: string
    /** 段号 */
    readonly segment: number
    /** 字节数 */
    readonly size: number
    /** 修改时间（毫秒），与段号、大小一起判定段是否变化 */
    readonly mtimeMs: number
}

/**
 * 增量读取游标：记录已经合并过的段版本。
 *
 * 键是段文件路径，值是读取时的「大小 + 修改时间」。两者都相同即认为段没有变化，
 * 不必再解析，也不必把它的记录重新排进合并队列。路径只增不减：压缩删掉段后，
 * 下次读取会把失效条目丢弃。
 */
export interface JournalCheckpoint {
    /** 游标版本，结构变化时递增 */
    readonly version: 1
    /** 段文件路径 → 已处理版本 */
    readonly segments: Record<string, { readonly size: number; readonly mtimeMs: number }>
}

/** 空游标。 */
export const emptyJournalCheckpoint: JournalCheckpoint = { version: 1, segments: {} }

/** 追加参数。 */
export interface AppendJournalOptions {
    /** 段轮转阈值，默认 64MB */
    maxBytes?: number
    /** 当前时间，便于测试 */
    now?: number
}

/** 追加结果。 */
export interface AppendJournalResult {
    /** 段文件路径 */
    readonly path: string
    /** 段号 */
    readonly segment: number
    /** 写入字节数 */
    readonly bytes: number
}

/** 段文件名正则。 */
const segmentPattern = /^seg-(\d{6})\.log$/

/**
 * 日志段解析缓存。
 *
 * 同步每次都会读全部段，而段是追加写的：只有正在写的尾段会变。按「大小 + mtime +
 * inode」失效即可复用已解析结果，避免每次同步把历史段整段重读重解析。
 */
const segmentCache = new Map<
    string,
    { size: number; mtimeMs: number; ino: number; segment: JournalSegment }
>()

/** 解析缓存上限；段很多时按最旧淘汰，避免常驻内存无限增长。 */
const segmentCacheLimit = 128

/**
 * 生成设备日志段目录。
 *
 * @param root 相册根目录
 * @param deviceId 设备 ID
 * @returns 目录绝对路径
 */
export function journalDeviceDir(root: string, deviceId: string): string {
    return join(root, '.px', 'metadata', 'journal', deviceId)
}

/**
 * 列出设备已存在的日志段，按段号升序。
 *
 * @param root 相册根目录
 * @param deviceId 设备 ID
 * @returns 段文件信息
 */
export function listJournalSegments(root: string, deviceId: string): JournalSegmentInfo[] {
    const directory = journalDeviceDir(root, deviceId)
    if (!existsSync(directory)) {
        return []
    }
    return readdirSync(directory)
        .map((name) => ({ name, match: segmentPattern.exec(name) }))
        .filter((entry): entry is { name: string; match: RegExpExecArray } => entry.match !== null)
        .map((entry) => {
            const path = join(directory, entry.name)
            const stat = statSync(path)
            return {
                path,
                device: deviceId,
                segment: Number.parseInt(entry.match[1] as string, 10),
                size: stat.size,
                mtimeMs: stat.mtimeMs,
            }
        })
        .sort((left, right) => left.segment - right.segment)
}

/**
 * 判断段文件末尾是否已有段尾。
 *
 * @param path 段文件路径
 * @returns 是否已封段
 */
function hasFooter(path: string): boolean {
    if (!existsSync(path)) {
        return false
    }
    // 只读段尾一小段：段文件可达数十 MB，整段读入只为看一眼最后一行不划算。
    const size = statSync(path).size
    const tailBytes = Math.min(size, 64 * 1024)
    const buffer = Buffer.alloc(tailBytes)
    let fd: number | undefined
    try {
        fd = openSync(path, 'r')
        readSync(fd, buffer, 0, tailBytes, size - tailBytes)
    } finally {
        if (fd !== undefined) {
            closeSync(fd)
        }
    }
    let end = buffer.length
    while (end > 0 && (buffer[end - 1] === 0x0a || buffer[end - 1] === 0x0d)) {
        end -= 1
    }
    let start = end - 1
    while (start >= 0 && buffer[start] !== 0x0a) {
        start -= 1
    }
    if (end <= start + 1) {
        return false
    }
    const last = buffer
        .subarray(start + 1, end)
        .toString('utf8')
        .trim()
    if (last.length === 0) {
        return false
    }
    try {
        const parsed = JSON.parse(last) as { type?: unknown }
        return parsed.type === 'footer'
    } catch {
        return false
    }
}

/**
 * 把一个日志段封尾，写入条数与 SHA-256。
 *
 * @param path 段文件路径
 * @returns 段尾；已存在段尾时返回现有值
 */
export function sealJournalSegment(path: string): JournalFooter {
    const existing = readJournalSegment(path)
    if (existing.footer) {
        return existing.footer
    }
    const footer: JournalFooter = {
        type: 'footer',
        count: existing.records.length,
        sha256: hashFile(path),
    }
    appendFileSync(path, `${JSON.stringify(footer)}\n`)
    return footer
}

/**
 * 分块计算文件 SHA-256。
 *
 * @param path 文件路径
 * @returns 十六进制摘要
 */
function hashFile(path: string): string {
    const hash = createHash('sha256')
    const fd = openSync(path, 'r')
    const buffer = Buffer.allocUnsafe(1024 * 1024)
    try {
        for (;;) {
            const read = readSync(fd, buffer, 0, buffer.length, null)
            if (read === 0) {
                break
            }
            hash.update(buffer.subarray(0, read))
        }
    } finally {
        closeSync(fd)
    }
    return hash.digest('hex')
}

/**
 * 向设备日志段追加记录，必要时轮转。
 *
 * @param root 相册根目录
 * @param deviceId 设备 ID
 * @param records 待追加记录
 * @param options 追加参数
 * @returns 追加结果
 */
export function appendJournalRecords(
    root: string,
    deviceId: string,
    records: readonly JournalRecordInput[],
    options: AppendJournalOptions = {},
): AppendJournalResult {
    const directory = journalDeviceDir(root, deviceId)
    mkdirSync(directory, { recursive: true })
    const maxBytes = options.maxBytes ?? 64 * 1024 * 1024
    const now = options.now ?? Date.now()

    const segments = listJournalSegments(root, deviceId)
    let current = segments.at(-1)
    if (current && hasFooter(current.path)) {
        current = undefined
    }

    let targetPath: string
    let segmentNumber: number
    let created = false
    if (current) {
        targetPath = current.path
        segmentNumber = current.segment
    } else {
        created = true
        segmentNumber = (segments.at(-1)?.segment ?? 0) + 1
        targetPath = join(directory, `seg-${String(segmentNumber).padStart(6, '0')}.log`)
        const header: JournalHeader = {
            type: 'header',
            version: 1,
            device: deviceId,
            segment: segmentNumber,
            createdAt: now,
        }
        writeFileSync(targetPath, `${JSON.stringify(header)}\n`)
    }

    const payload = records.map((record) => `${JSON.stringify(record)}\n`).join('')
    const payloadBytes = Buffer.byteLength(payload)
    const currentSize = statSync(targetPath).size
    if (!created && currentSize + payloadBytes > maxBytes) {
        sealJournalSegment(targetPath)
        const nextNumber = segmentNumber + 1
        targetPath = join(directory, `seg-${String(nextNumber).padStart(6, '0')}.log`)
        const header: JournalHeader = {
            type: 'header',
            version: 1,
            device: deviceId,
            segment: nextNumber,
            createdAt: now,
        }
        writeFileSync(targetPath, `${JSON.stringify(header)}\n`)
        segmentNumber = nextNumber
    }

    if (payload.length > 0) {
        appendFileSync(targetPath, payload)
    }
    return { path: targetPath, segment: segmentNumber, bytes: payloadBytes }
}

/**
 * 解析并校验单个日志段。
 *
 * 崩溃留下的半行会被忽略；中段损坏或摘要不符会标记为隔离。
 *
 * @param path 段文件路径
 * @returns 解析结果
 */
/** 日志段流式读取的块大小；避免为超长段一次性分配整段内存。 */
const segmentReadChunkBytes = 256 * 1024

/**
 * 解析单个日志段。
 *
 * 读取全程按块推进：只有当前行会驻留内存，段文件再大也不会出现整段 Buffer 峰值。
 * 段尾摘要按「段尾之前的全部字节」增量计算，语义与整段读入后哈希一致。
 *
 * @param path 段文件路径
 * @returns 解析结果
 */
export function readJournalSegment(path: string): JournalSegment {
    const stat = statSync(path)
    const cached = segmentCache.get(path)
    if (
        cached &&
        cached.size === stat.size &&
        cached.mtimeMs === stat.mtimeMs &&
        cached.ino === stat.ino
    ) {
        // 记录数组复制一份：调用方会排序/过滤，不能让它改到缓存里的对象。
        return { ...cached.segment, records: [...cached.segment.records] }
    }
    const device = path.split(/[\\/]/).at(-2) ?? ''
    const fileName = path.split(/[\\/]/).at(-1) ?? ''
    const segment = Number.parseInt(segmentPattern.exec(fileName)?.[1] ?? '0', 10)

    const state: { header: JournalHeader | null; footer: JournalFooter | null } = {
        header: null,
        footer: null,
    }
    let corruptReason: string | null = null
    const records: JournalRecordInput[] = []
    const hash = createHash('sha256')
    // 段尾出现后不再继续摘要：段尾摘要覆盖的是它之前的内容。
    let hashing = true
    let lineIndex = 0

    /**
     * 处理一行原始字节。
     *
     * @param bytes 行内容（不含换行符）
     * @param terminated 是否以换行符结束
     * @returns 无
     */
    const consumeLine = (bytes: Buffer, terminated: boolean): void => {
        const index = lineIndex
        lineIndex += 1
        const text = bytes.toString('utf8')
        const includeNewline = terminated ? Buffer.from('\n') : undefined
        let parsed: unknown
        let jsonOk = true
        try {
            parsed = JSON.parse(text)
        } catch {
            jsonOk = false
        }
        if (!jsonOk) {
            if (!terminated) {
                // 崩溃留下的半行：忽略，不把整段标记为损坏。
                return
            }
            if (hashing) {
                hash.update(bytes)
                hash.update(includeNewline as Buffer)
            }
            if (text.trim().length > 0) {
                corruptReason ??= `第 ${String(index + 1)} 行不是合法 JSON`
            }
            return
        }
        const typed = parsed as { type?: unknown }
        if (typed.type === 'footer') {
            state.footer = typed as JournalFooter
            const actual = hashing ? hash.digest('hex') : null
            hashing = false
            if (state.footer.sha256 !== actual) {
                corruptReason ??= '段尾 SHA-256 不匹配'
            }
            return
        }
        if (hashing) {
            hash.update(bytes)
            if (includeNewline) {
                hash.update(includeNewline)
            }
        }
        if (text.trim().length === 0) {
            return
        }
        if (typed.type === 'header') {
            if (index !== 0) {
                corruptReason ??= '段头不在首行'
            }
            state.header = typed as JournalHeader
            return
        }
        if (corruptReason) {
            return
        }
        records.push(parsed as JournalRecordInput)
    }

    const fd = openSync(path, 'r')
    const chunk = Buffer.allocUnsafe(segmentReadChunkBytes)
    let carry = Buffer.alloc(0)
    try {
        for (;;) {
            const read = readSync(fd, chunk, 0, chunk.length, null)
            if (read === 0) {
                break
            }
            const data =
                carry.length > 0
                    ? Buffer.concat([carry, chunk.subarray(0, read)])
                    : Buffer.from(chunk.subarray(0, read))
            let start = 0
            for (let index = 0; index < data.length; index += 1) {
                if (data[index] === 0x0a) {
                    consumeLine(data.subarray(start, index), true)
                    start = index + 1
                }
            }
            carry = Buffer.from(data.subarray(start))
        }
    } finally {
        closeSync(fd)
    }
    if (carry.length > 0) {
        // 只有完整 JSON 才当作一条记录；否则视为崩溃留下的半行。
        try {
            JSON.parse(carry.toString('utf8'))
            consumeLine(carry, false)
        } catch {
            // 忽略半行。
        }
    }

    if (!state.header) {
        corruptReason ??= '缺少段头'
    }
    if (state.footer && state.footer.count !== records.length) {
        corruptReason ??= '段尾记录数不匹配'
    }

    const parsed: JournalSegment = {
        path,
        device,
        segment,
        header: state.header,
        records,
        footer: state.footer,
        corruptReason,
    }
    if (segmentCache.size >= segmentCacheLimit) {
        const oldest = segmentCache.keys().next().value
        if (oldest !== undefined) {
            segmentCache.delete(oldest)
        }
    }
    segmentCache.set(path, {
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        ino: stat.ino,
        segment: parsed,
    })
    return parsed
}

/** 读取整个日志的结果。 */
export interface ReadJournalResult {
    /** 有效记录，按 HLC 升序 */
    readonly records: JournalRecordInput[]
    /** 全部段解析结果 */
    readonly segments: JournalSegment[]
    /** 全部段文件信息，用于统计设备与段数 */
    readonly listing: JournalSegmentInfo[]
    /** 被隔离的段路径与原因 */
    readonly corrupted: { path: string; reason: string }[]
}

/**
 * 读取相册日志，指定设备时只读该设备。
 *
 * @param root 相册根目录
 * @param deviceId 设备 ID，省略表示读取全部设备
 * @returns 日志读取结果
 */
export function readJournal(root: string, deviceId?: string): ReadJournalResult {
    const segments: JournalSegment[] = []
    const corrupted: { path: string; reason: string }[] = []
    const listing = listAllSegments(root, deviceId)
    for (const info of listing) {
        const parsed = readJournalSegment(info.path)
        segments.push(parsed)
        if (parsed.corruptReason) {
            corrupted.push({ path: parsed.path, reason: parsed.corruptReason })
        }
    }

    const records = segments.flatMap((segment) => segment.records).sort(compareRecords)
    return { records, segments, corrupted, listing }
}

/**
 * 列出参与同步的段：不指定设备时遍历日志根下的所有设备目录。
 *
 * @param root 相册根目录
 * @param deviceId 设备 ID，省略表示全部
 * @returns 段文件信息
 */
function listAllSegments(root: string, deviceId?: string): JournalSegmentInfo[] {
    const journalRoot = join(root, '.px', 'metadata', 'journal')
    const devices = deviceId
        ? [deviceId]
        : existsSync(journalRoot)
          ? readdirSync(journalRoot, { withFileTypes: true })
                .filter((entry) => entry.isDirectory())
                .map((entry) => entry.name)
          : []
    return devices.flatMap((device) => listJournalSegments(root, device))
}

/**
 * 按 HLC 比较两条记录，供合并前排序。
 *
 * @param left 记录
 * @param right 记录
 * @returns 比较结果
 */
function compareRecords(left: JournalRecordInput, right: JournalRecordInput): number {
    const [leftWall, leftCounter, leftDevice] = left.hlc
    const [rightWall, rightCounter, rightDevice] = right.hlc
    if (leftWall !== rightWall) {
        return leftWall - rightWall
    }
    if (leftCounter !== rightCounter) {
        return leftCounter - rightCounter
    }
    return leftDevice < rightDevice ? -1 : leftDevice > rightDevice ? 1 : 0
}

/** 增量读取结果。 */
export interface ReadJournalSinceResult {
    /** 本次新段中的记录，按 HLC 升序 */
    readonly records: JournalRecordInput[]
    /** 本次实际解析的段（新增或内容变化） */
    readonly segments: JournalSegment[]
    /** 全部段文件信息，用于统计设备数 */
    readonly listing: JournalSegmentInfo[]
    /** 被隔离的段路径与原因 */
    readonly corrupted: { path: string; reason: string }[]
    /** 合并成功后应当持久化的新游标 */
    readonly checkpoint: JournalCheckpoint
}

/**
 * 增量读取日志：只解析游标之后新增或变化的段。
 *
 * 段是追加写的，封段后内容不再变化；压缩会删除已经并入快照的段。
 * 因此「大小 + 修改时间」不变就可以跳过解析与重放，日志增长不再让每次同步
 * 重新排序全部历史。被隔离的段不写进游标，下次仍会重新检查，避免损坏被掩盖。
 *
 * @param root 相册根目录
 * @param checkpoint 上次合并成功后的游标
 * @returns 增量读取结果；合并提交后才应持久化其中的游标
 */
export function readJournalSince(
    root: string,
    checkpoint: JournalCheckpoint,
): ReadJournalSinceResult {
    const listing = listAllSegments(root)
    const segments: JournalSegment[] = []
    const corrupted: { path: string; reason: string }[] = []
    const next: Record<string, { size: number; mtimeMs: number }> = {}
    for (const info of listing) {
        const seen = checkpoint.segments[info.path]
        const unchanged =
            seen !== undefined && seen.size === info.size && seen.mtimeMs === info.mtimeMs
        if (unchanged) {
            next[info.path] = { size: info.size, mtimeMs: info.mtimeMs }
            continue
        }
        const parsed = readJournalSegment(info.path)
        if (parsed.corruptReason) {
            corrupted.push({ path: parsed.path, reason: parsed.corruptReason })
            continue
        }
        segments.push(parsed)
        next[info.path] = { size: info.size, mtimeMs: info.mtimeMs }
    }
    const records = segments.flatMap((segment) => segment.records).sort(compareRecords)
    return { records, segments, listing, corrupted, checkpoint: { version: 1, segments: next } }
}

/** 已封段读取结果。 */
export interface ReadSealedJournalResult {
    /** 本次新解析出的记录，按 HLC 升序 */
    readonly records: JournalRecordInput[]
    /** 全部已封段（含游标命中的），供压缩登记与清理 */
    readonly sealed: JournalSegmentInfo[]
    /** 被隔离的段路径与原因 */
    readonly corrupted: { path: string; reason: string }[]
    /** 本次处理成功后应当持久化的段级游标 */
    readonly checkpoint: JournalCheckpoint
}

/**
 * 只读取已封段的日志记录。
 *
 * 压缩只处理已经封尾、内容不会再变的段：正在写的活动段继续留给下一次同步/压缩，
 * 这样快照不会漏掉尚未合并的变更。游标命中的段不再解析，但仍在 `sealed` 里返回，
 * 供清单登记与删除；损坏段不进游标，下次会重新检查。
 *
 * @param root 相册根目录
 * @param checkpoint 上次压缩成功后的段级游标
 * @returns 已封段记录、段列表与新游标
 */
export function readJournalSealed(
    root: string,
    checkpoint: JournalCheckpoint,
): ReadSealedJournalResult {
    const listing = listAllSegments(root)
    const sealed: JournalSegmentInfo[] = []
    const corrupted: { path: string; reason: string }[] = []
    const records: JournalRecordInput[] = []
    const next: Record<string, { size: number; mtimeMs: number }> = {}
    for (const info of listing) {
        // 活动段可能正在被追加，压缩不读、更不删。
        if (!hasFooter(info.path)) {
            continue
        }
        const seen = checkpoint.segments[info.path]
        const unchanged =
            seen !== undefined && seen.size === info.size && seen.mtimeMs === info.mtimeMs
        if (!unchanged) {
            const parsed = readJournalSegment(info.path)
            if (parsed.corruptReason) {
                corrupted.push({ path: parsed.path, reason: parsed.corruptReason })
                continue
            }
            records.push(...parsed.records)
        }
        sealed.push(info)
        next[info.path] = { size: info.size, mtimeMs: info.mtimeMs }
    }
    records.sort(compareRecords)
    return { records, sealed, corrupted, checkpoint: { version: 1, segments: next } }
}
