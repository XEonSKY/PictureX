import { mkdir, open, readdir, readFile, rename, rm } from 'node:fs/promises'
import { basename, dirname } from 'node:path'
import { crc32 as zlibCrc32 } from 'node:zlib'
import { invalidateFdPool, readFileAt } from '../io/fd-pool'
import { getActiveDeviceProfile } from '../io/device-profile'

/** PackStore v2 文件魔数。 */
export const packStoreHeaderMagic = Buffer.from('PXPK')
/** 尾部 footer 魔数。 */
export const packStoreFooterMagic = Buffer.from('PXF2')
const headerBytes = 16
const recordHeaderBytes = 20
const footerBytes = 24
const formatVersion = 2
const defaultSegmentMaxBytes = 8 * 1024 * 1024
/** 默认单次写块大小：4MB 在 HDD/NTFS 上接近最佳顺序写窗口，同时限制峰值缓冲。 */
const defaultWriteChunkBytes = 4 * 1024 * 1024

/**
 * 把 data 完整写入指定位置；处理短写，写不动时抛错。
 *
 * @param handle 已打开的可写句柄
 * @param data 待写字节
 * @param position 起始偏移
 * @returns 写入结束后的位置
 * @throws {Error} 写调用未推进时抛出
 */
async function writeAllAt(
    handle: Awaited<ReturnType<typeof open>>,
    data: Buffer,
    position: number,
): Promise<number> {
    let offset = 0
    while (offset < data.length) {
        const { bytesWritten } = await handle.write(
            data,
            offset,
            data.length - offset,
            position + offset,
        )
        if (bytesWritten <= 0) {
            throw new Error('PackStore 段写入未推进')
        }
        offset += bytesWritten
    }
    return position + data.length
}

/**
 * 把小缓冲合并成不超过 chunkBytes 的块后顺序写入，减少系统调用与写放大。
 *
 * @param handle 已打开的可写句柄
 * @param buffers 顺序写入的缓冲列表
 * @param start 起始偏移
 * @param chunkBytes 单次写块上限
 * @returns 写入结束后的位置
 */
async function writeBuffersAt(
    handle: Awaited<ReturnType<typeof open>>,
    buffers: readonly Buffer[],
    start: number,
    chunkBytes: number,
): Promise<number> {
    let position = start
    let pending: Buffer[] = []
    let pendingBytes = 0
    const flush = async (): Promise<void> => {
        if (pendingBytes === 0) {
            return
        }
        const merged =
            pending.length === 1 ? (pending[0] as Buffer) : Buffer.concat(pending, pendingBytes)
        position = await writeAllAt(handle, merged, position)
        pending = []
        pendingBytes = 0
    }
    for (const buffer of buffers) {
        if (buffer.length === 0) {
            continue
        }
        if (buffer.length >= chunkBytes) {
            await flush()
            position = await writeAllAt(handle, buffer, position)
            continue
        }
        if (pendingBytes + buffer.length > chunkBytes) {
            await flush()
        }
        pending.push(buffer)
        pendingBytes += buffer.length
    }
    await flush()
    return position
}

/** 派生缓存种类：用于同一格式按用途隔离。 */
export type PackStoreKind = 'tier' | 'video' | 'pixiv' | 'profile'

const kindCodes: Record<PackStoreKind, number> = { tier: 1, video: 2, pixiv: 3, profile: 4 }

/** 打开的 PackStore v2 参数。 */
export interface OpenPackStoreOptions {
    /** 段文件前缀（绝对路径，不含 `.N.seg` 后缀） */
    readonly basePath: string
    /** 缓存种类 */
    readonly kind: PackStoreKind
    /** 单段达到该字节数后滚动新段；默认 8MB */
    readonly segmentMaxBytes?: number
    /** 读取时校验 CRC32（调试/完整性巡检） */
    readonly verifyOnRead?: boolean
    /** 单次写系统调用的最大字节数；默认 4MB，大段按块顺序写出减少小写入 */
    readonly writeChunkBytes?: number
    /** 写段前按最终大小预分配文件（truncate）；默认开启，顺序大块写减少 NTFS 碎片 */
    readonly preallocate?: boolean
}

/** 待追加记录。 */
export interface PackStoreAppendItem {
    /** 稳定键（如 album:seq:tier） */
    readonly key: string
    /** 负载字节 */
    readonly data: Buffer
}

/** 已落盘记录位置。 */
export interface PackStoreRecord {
    /** 键 */
    readonly key: string
    /** 段序号 */
    readonly segment: number
    /** 段内绝对偏移 */
    readonly offset: number
    /** 负载长度 */
    readonly length: number
    /** CRC32 */
    readonly crc32: number
}

/** 段清单条目（含墓碑）。 */
interface ManifestEntry {
    readonly key: string
    readonly offset: number
    readonly length: number
    readonly crc32: number
    readonly deleted?: boolean
}

interface SegmentState {
    readonly index: number
    readonly path: string
    /** 最新 manifest 的起始偏移；追加前会 truncate 到这里。 */
    manifestOffset: number
    /** 本段文件大小。 */
    size: number
    /** 本段所有键（含墓碑），同一段内后写覆盖先写。 */
    readonly entries: Map<string, ManifestEntry>
}

/** 存储统计。 */
export interface PackStoreStats {
    /** 段数量 */
    readonly segments: number
    /** 当前存活键数 */
    readonly liveKeys: number
    /** 墓碑键数 */
    readonly tombstones: number
    /** 全部段文件总字节 */
    readonly totalBytes: number
    /** 存活负载字节 */
    readonly liveBytes: number
}

/** 计算 buffer 的 CRC32（原生实现）。 */
function crc32(data: Buffer): number {
    return zlibCrc32(data) >>> 0
}

/** 写段头。 */
function encodeHeader(kind: PackStoreKind): Buffer {
    const header = Buffer.alloc(headerBytes)
    packStoreHeaderMagic.copy(header, 0)
    header.writeUInt16LE(formatVersion, 4)
    header.writeUInt16LE(0, 6)
    header.writeUInt32LE(kindCodes[kind], 8)
    header.writeUInt32LE(crc32(header.subarray(0, 12)), 12)
    return header
}

/** 校验并解析段头。 */
function decodeHeader(header: Buffer, kind: PackStoreKind): boolean {
    if (header.length < headerBytes || !header.subarray(0, 4).equals(packStoreHeaderMagic)) {
        return false
    }
    if (header.readUInt16LE(4) !== formatVersion) {
        return false
    }
    if (header.readUInt32LE(8) !== kindCodes[kind]) {
        return false
    }
    return header.readUInt32LE(12) === crc32(header.subarray(0, 12))
}

/** 构造单条记录字节。 */
function encodeRecord(key: string, data: Buffer, tombstone: boolean): Buffer {
    const keyBuffer = Buffer.from(key, 'utf8')
    const payload = tombstone ? Buffer.alloc(0) : data
    const header = Buffer.alloc(recordHeaderBytes)
    header.writeUInt32LE(payload.length, 0)
    header.writeUInt32LE(tombstone ? 0 : crc32(payload), 4)
    header.writeUInt16LE(keyBuffer.length, 8)
    header.writeUInt16LE(tombstone ? 2 : 1, 10)
    return Buffer.concat([header, keyBuffer, payload])
}

/** 构造尾部 footer。 */
function encodeFooter(manifestOffset: number, manifest: Buffer): Buffer {
    const footer = Buffer.alloc(footerBytes)
    footer.writeBigUInt64LE(BigInt(manifestOffset), 0)
    footer.writeUInt32LE(manifest.length, 8)
    footer.writeUInt32LE(crc32(manifest), 12)
    packStoreFooterMagic.copy(footer, 16)
    footer.writeUInt32LE(formatVersion, 20)
    return footer
}

/** 序列化段清单。 */
function encodeManifest(entries: Iterable<ManifestEntry>): Buffer {
    return Buffer.from(JSON.stringify([...entries]), 'utf8')
}

/** 校验单条 manifest 条目是否指向段内合法字节。 */
function isValidManifestEntry(value: unknown, fileSize: number): value is ManifestEntry {
    if (value === null || typeof value !== 'object') {
        return false
    }
    const entry = value as Record<string, unknown>
    if (typeof entry['key'] !== 'string' || entry['key'].length === 0) {
        return false
    }
    const offset = entry['offset']
    const length = entry['length']
    const crc = entry['crc32']
    if (
        typeof offset !== 'number' ||
        typeof length !== 'number' ||
        typeof crc !== 'number' ||
        !Number.isInteger(offset) ||
        !Number.isInteger(length) ||
        offset < headerBytes ||
        length < 0 ||
        offset + length > fileSize
    ) {
        return false
    }
    return true
}

/**
 * 从段尾部 footer+manifest 快速读取清单；校验失败返回 null 由调用方走记录扫描恢复。
 *
 * @param bytes 完整段文件字节
 * @param kind 期望的缓存种类
 * @returns 清单与 manifest 起始偏移；无效时为 null
 */
function parseFooterManifest(
    bytes: Buffer,
    kind: PackStoreKind,
): { manifestOffset: number; entries: ManifestEntry[] } | null {
    if (bytes.length < headerBytes + footerBytes || !decodeHeader(bytes, kind)) {
        return null
    }
    const footerOffset = bytes.length - footerBytes
    if (!bytes.subarray(footerOffset + 16, footerOffset + 20).equals(packStoreFooterMagic)) {
        return null
    }
    if (bytes.readUInt32LE(footerOffset + 20) !== formatVersion) {
        return null
    }
    const manifestOffset = Number(bytes.readBigUInt64LE(footerOffset))
    const manifestLength = bytes.readUInt32LE(footerOffset + 8)
    const manifestCrc = bytes.readUInt32LE(footerOffset + 12)
    if (
        manifestOffset < headerBytes ||
        manifestLength <= 0 ||
        manifestOffset + manifestLength > footerOffset
    ) {
        return null
    }
    const manifest = bytes.subarray(manifestOffset, manifestOffset + manifestLength)
    if (crc32(manifest) !== manifestCrc) {
        return null
    }
    try {
        const parsed = JSON.parse(manifest.toString('utf8')) as unknown
        if (
            !Array.isArray(parsed) ||
            !parsed.every((entry) => isValidManifestEntry(entry, bytes.length))
        ) {
            return null
        }
        const entries = parsed.map((entry) => {
            const record = entry as ManifestEntry
            return { ...record, ...(record.deleted === true ? { deleted: true } : {}) }
        })
        return { manifestOffset, entries }
    } catch {
        return null
    }
}

/**
 * 扫描段内记录以恢复有效 manifest（footer 损坏/缺失时的崩溃恢复路径）。
 *
 * 扫描到第一条无法解释的尾部记录即停止，丢失最后一个 manifest 之后未登记的孤儿字节。
 *
 * @param bytes 完整段文件字节
 * @param kind 期望的缓存种类
 * @returns 恢复出的清单；段头损坏时为空
 */
function scanSegmentRecords(
    bytes: Buffer,
    kind: PackStoreKind,
): { entries: ManifestEntry[]; validEnd: number } {
    if (!decodeHeader(bytes, kind)) {
        return { entries: [], validEnd: 0 }
    }
    const entries: ManifestEntry[] = []
    let cursor = headerBytes
    while (cursor + recordHeaderBytes <= bytes.length) {
        const payloadLength = bytes.readUInt32LE(cursor)
        const recordCrc = bytes.readUInt32LE(cursor + 4)
        const keyLength = bytes.readUInt16LE(cursor + 8)
        const recordKind = bytes.readUInt16LE(cursor + 10)
        if (keyLength === 0 || keyLength > 4096 || (recordKind !== 1 && recordKind !== 2)) {
            break
        }
        const keyStart = cursor + recordHeaderBytes
        const payloadStart = keyStart + keyLength
        const end = payloadStart + payloadLength
        if (end > bytes.length) {
            break
        }
        const key = bytes.subarray(keyStart, payloadStart).toString('utf8')
        if (recordKind === 2) {
            entries.push({ key, offset: 0, length: 0, crc32: 0, deleted: true })
        } else {
            entries.push({
                key,
                offset: payloadStart,
                length: payloadLength,
                crc32: recordCrc,
            })
        }
        cursor = end
    }
    return { entries, validEnd: cursor }
}

/**
 * 只追加分段 PackStore v2：段文件 + 尾部 manifest + 墓碑 + 后台压缩 + 崩溃恢复。
 *
 * 旧 v1 pack 不做迁移；调用方在格式版本升级时整体丢弃并从索引重建，交给本类创建新段。
 */
export class SegmentedPackStore {
    private readonly options: Required<OpenPackStoreOptions>
    private readonly segments: SegmentState[] = []
    private writeChain: Promise<void> = Promise.resolve()
    private opened = false

    /**
     * @param options 段前缀、种类与阈值
     */
    constructor(options: OpenPackStoreOptions) {
        this.options = {
            verifyOnRead: false,
            segmentMaxBytes: defaultSegmentMaxBytes,
            writeChunkBytes: defaultWriteChunkBytes,
            preallocate: true,
            ...options,
        }
    }

    /**
     * 打开并恢复已有段：先读尾部 manifest，失败时扫描段内记录。
     *
     * @returns 无
     */
    async open(): Promise<void> {
        if (this.opened) {
            return
        }
        await mkdir(dirname(this.options.basePath), { recursive: true })
        const directory = dirname(this.options.basePath)
        const prefix = `${basename(this.options.basePath)}.`
        const indexes: number[] = []
        try {
            for (const name of await readdir(directory)) {
                if (!name.startsWith(prefix) || !name.endsWith('.seg')) {
                    continue
                }
                const middle = name.slice(prefix.length, -4)
                if (/^\d+$/.test(middle)) {
                    indexes.push(Number(middle))
                }
            }
        } catch {
            // 新目录由 mkdir 保证存在；读取失败时按空库启动。
        }
        indexes.sort((left, right) => left - right)
        for (const index of indexes) {
            const path = this.segmentPath(index)
            try {
                const bytes = await readFile(path)
                const fast = parseFooterManifest(bytes, this.options.kind)
                const scanned = fast === null ? scanSegmentRecords(bytes, this.options.kind) : null
                const entries = fast?.entries ?? scanned?.entries ?? []
                this.segments.push({
                    index,
                    path,
                    manifestOffset: fast?.manifestOffset ?? scanned?.validEnd ?? headerBytes,
                    size: bytes.length,
                    entries: new Map(entries.map((entry) => [entry.key, entry])),
                })
            } catch {
                // 坏段跳过；对应索引由读取缺失触发自愈重建。
            }
        }
        this.opened = true
    }

    /** @returns 段文件绝对路径 */
    private segmentPath(index: number): string {
        return `${this.options.basePath}.${String(index)}.seg`
    }

    /** 在实例内串行执行写任务。 */
    private serialized<T>(task: () => Promise<T>): Promise<T> {
        const run = this.writeChain.then(task, task)
        this.writeChain = run.then(
            () => undefined,
            () => undefined,
        )
        return run
    }

    /**
     * 当前活动段；不存在时创建 0 号段。
     *
     * @returns 活动段状态
     */
    private async activeSegment(): Promise<SegmentState> {
        const last = this.segments.at(-1)
        if (last !== undefined) {
            return last
        }
        const index = 0
        const path = this.segmentPath(index)
        const header = encodeHeader(this.options.kind)
        const manifest = encodeManifest([])
        const footer = encodeFooter(headerBytes, manifest)
        const handle = await open(path, 'w')
        try {
            await handle.write(
                Buffer.concat([header, manifest, footer]),
                0,
                header.length + manifest.length + footer.length,
                0,
            )
        } finally {
            await handle.close()
        }
        const state: SegmentState = {
            index,
            path,
            manifestOffset: headerBytes,
            size: headerBytes + manifest.length + footer.length,
            entries: new Map(),
        }
        this.segments.push(state)
        return state
    }

    /**
     * 追加一批记录：同段一次写入记录 + 新 manifest + footer。
     *
     * @param items 待写记录
     * @returns 与输入同序的位置
     */
    async appendMany(items: readonly PackStoreAppendItem[]): Promise<PackStoreRecord[]> {
        if (items.length === 0) {
            return []
        }
        await this.open()
        return this.serialized(async () => {
            for (const item of items) {
                if (item.key.length === 0 || item.key.length > 4096) {
                    throw new RangeError('PackStore 键长度非法')
                }
            }
            const estimated = items.reduce((total, item) => total + item.data.length + 64, 0)
            let segment = await this.activeSegment()
            if (
                segment.entries.size > 0 &&
                segment.size + estimated > this.options.segmentMaxBytes
            ) {
                segment = await this.createNextSegment(segment.index + 1)
            }
            // 旧 manifest 末尾之后才是可追加区；截掉旧 manifest/footer 后顺序写新记录。
            const start = Math.max(headerBytes, segment.manifestOffset)
            const recordBuffers: Buffer[] = []
            const newEntries: ManifestEntry[] = []
            let cursor = start
            const result: PackStoreRecord[] = []
            for (const item of items) {
                const record = encodeRecord(item.key, item.data, false)
                const keyLength = Buffer.byteLength(item.key, 'utf8')
                const payloadOffset = cursor + recordHeaderBytes + keyLength
                const entry: ManifestEntry = {
                    key: item.key,
                    offset: payloadOffset,
                    length: item.data.length,
                    crc32: crc32(item.data),
                }
                newEntries.push(entry)
                result.push({
                    key: item.key,
                    segment: segment.index,
                    offset: payloadOffset,
                    length: item.data.length,
                    crc32: entry.crc32,
                })
                recordBuffers.push(record)
                cursor += record.length
            }
            const entries = new Map(segment.entries)
            for (const entry of newEntries) {
                entries.set(entry.key, entry)
            }
            const manifest = encodeManifest(entries.values())
            const footer = encodeFooter(cursor, manifest)
            const finalSize = cursor + manifest.length + footer.length
            const handle = await open(segment.path, 'r+')
            try {
                if (this.options.preallocate) {
                    // 先按最终大小一次性预分配，再顺序写记录/manifest/footer：避免边写边扩展造成碎片。
                    await handle.truncate(finalSize)
                } else {
                    // 截掉旧 manifest/footer，但保留段头和 start 之前的记录。
                    await handle.truncate(start)
                }
                const end = await writeBuffersAt(
                    handle,
                    [...recordBuffers, manifest, footer],
                    start,
                    this.options.writeChunkBytes,
                )
                if (end !== finalSize) {
                    throw new Error('PackStore 段写入长度不一致')
                }
                if (!this.options.preallocate) {
                    await handle.truncate(finalSize)
                }
            } finally {
                await handle.close()
            }
            segment.manifestOffset = cursor
            segment.size = finalSize
            segment.entries.clear()
            for (const [key, entry] of entries) {
                segment.entries.set(key, entry)
            }
            await invalidateFdPool(segment.path)
            return result
        })
    }

    /**
     * 追加单条记录。
     *
     * @param key 键
     * @param data 负载
     * @returns 位置
     */
    async append(key: string, data: Buffer): Promise<PackStoreRecord> {
        return (await this.appendMany([{ key, data }]))[0] as PackStoreRecord
    }

    /** 创建并打开指定序号的新空段。 */
    private async createNextSegment(index: number): Promise<SegmentState> {
        const path = this.segmentPath(index)
        const header = encodeHeader(this.options.kind)
        const manifest = encodeManifest([])
        const footer = encodeFooter(headerBytes, manifest)
        const handle = await open(path, 'w')
        try {
            await handle.write(
                Buffer.concat([header, manifest, footer]),
                0,
                header.length + manifest.length + footer.length,
                0,
            )
        } finally {
            await handle.close()
        }
        const state: SegmentState = {
            index,
            path,
            manifestOffset: headerBytes,
            size: headerBytes + manifest.length + footer.length,
            entries: new Map(),
        }
        this.segments.push(state)
        return state
    }

    /**
     * 在全部段上按从新到旧查找最新记录（墓碑优先）。
     *
     * @param key 键
     * @returns 最新记录位置；不存在或已墓碑时为 null
     */
    private locate(key: string): { segment: SegmentState; entry: ManifestEntry } | null {
        for (let index = this.segments.length - 1; index >= 0; index -= 1) {
            const segment = this.segments[index]
            if (!segment) {
                continue
            }
            const entry = segment.entries.get(key)
            if (entry !== undefined) {
                return entry.deleted === true ? null : { segment, entry }
            }
        }
        return null
    }

    /**
     * 读取键的最新数据；墓碑或不存在返回 null。
     *
     * @param key 键
     * @returns 负载字节；缺失时为 null
     */
    async read(key: string): Promise<Buffer | null> {
        await this.open()
        const located = this.locate(key)
        if (located === null) {
            return null
        }
        const { segment, entry } = located
        const profile = getActiveDeviceProfile()
        const readAheadBytes = profile.kind === 'ssd' ? 0 : profile.readAheadBytes
        const data = await readFileAt(segment.path, entry.offset, entry.length, readAheadBytes)
        if (this.options.verifyOnRead && crc32(data) !== entry.crc32) {
            throw new Error(`PackStore CRC32 校验失败：${entry.key}`)
        }
        return data
    }

    /**
     * 写入墓碑（O(1)，不重写旧段）。
     *
     * @param key 键
     * @returns 无
     */
    async delete(key: string): Promise<void> {
        await this.open()
        await this.serialized(async () => {
            let segment = await this.activeSegment()
            if (
                segment.size + key.length + 96 > this.options.segmentMaxBytes &&
                segment.entries.size > 0
            ) {
                segment = await this.createNextSegment(segment.index + 1)
            }
            const start = Math.max(headerBytes, segment.manifestOffset)
            const record = encodeRecord(key, Buffer.alloc(0), true)
            const entries = new Map(segment.entries)
            entries.set(key, { key, offset: 0, length: 0, crc32: 0, deleted: true })
            const manifest = encodeManifest(entries.values())
            const manifestOffset = start + record.length
            const footer = encodeFooter(manifestOffset, manifest)
            const handle = await open(segment.path, 'r+')
            try {
                await handle.truncate(start)
                await handle.write(record, 0, record.length, start)
                await handle.write(manifest, 0, manifest.length, manifestOffset)
                await handle.write(footer, 0, footer.length, manifestOffset + manifest.length)
                await handle.truncate(manifestOffset + manifest.length + footer.length)
            } finally {
                await handle.close()
            }
            segment.manifestOffset = manifestOffset
            segment.size = manifestOffset + manifest.length + footer.length
            segment.entries.clear()
            for (const [entryKey, entry] of entries) {
                segment.entries.set(entryKey, entry)
            }
            await invalidateFdPool(segment.path)
        })
    }

    /**
     * 列出当前存活键及最终位置（从旧到新应用墓碑）。
     *
     * @returns 存活记录列表
     */
    async listLive(): Promise<PackStoreRecord[]> {
        await this.open()
        const live = new Map<string, PackStoreRecord>()
        for (const segment of this.segments) {
            for (const [key, entry] of segment.entries) {
                if (entry.deleted === true) {
                    live.delete(key)
                    continue
                }
                live.set(key, {
                    key,
                    segment: segment.index,
                    offset: entry.offset,
                    length: entry.length,
                    crc32: entry.crc32,
                })
            }
        }
        return [...live.values()]
    }

    /**
     * 按段压缩：把所有存活记录顺序写入新段后原子 rename，再删除旧段。
     *
     * 新段在旧段删除前可见，崩溃后读取仍以新段为准；墓碑随压缩清除。
     *
     * @returns 压缩统计
     */
    async compact(): Promise<{ bytesBefore: number; bytesAfter: number; records: number }> {
        await this.open()
        return this.serialized(async () => {
            const live = await this.listLive()
            const bytesBefore = this.segments.reduce((total, segment) => total + segment.size, 0)
            const newIndex = (this.segments.at(-1)?.index ?? -1) + 1
            const target = this.segmentPath(newIndex)
            const temporary = `${target}.compact-${String(process.pid)}-${String(Date.now())}`
            const header = encodeHeader(this.options.kind)
            const records: Buffer[] = []
            const entries: ManifestEntry[] = []
            let cursor = headerBytes
            for (const item of live) {
                const data = await this.read(item.key)
                if (data === null) {
                    continue
                }
                const record = encodeRecord(item.key, data, false)
                const keyLength = Buffer.byteLength(item.key, 'utf8')
                const offset = cursor + recordHeaderBytes + keyLength
                entries.push({ key: item.key, offset, length: data.length, crc32: crc32(data) })
                records.push(record)
                cursor += record.length
            }
            const manifest = encodeManifest(entries)
            const footer = encodeFooter(cursor, manifest)
            const finalSize = cursor + manifest.length + footer.length
            const handle = await open(temporary, 'w')
            try {
                if (this.options.preallocate) {
                    await handle.truncate(finalSize)
                }
                const end = await writeBuffersAt(
                    handle,
                    [header, ...records, manifest, footer],
                    0,
                    this.options.writeChunkBytes,
                )
                if (end !== finalSize) {
                    throw new Error('PackStore 压缩写入长度不一致')
                }
                await handle.sync()
            } finally {
                await handle.close()
            }
            await rename(temporary, target)
            const oldPaths = this.segments.map((segment) => segment.path)
            const newState: SegmentState = {
                index: newIndex,
                path: target,
                manifestOffset: cursor,
                size: cursor + manifest.length + footer.length,
                entries: new Map(entries.map((entry) => [entry.key, entry])),
            }
            this.segments.splice(0, this.segments.length, newState)
            await Promise.all(oldPaths.map((path) => invalidateFdPool(path)))
            for (const path of oldPaths) {
                if (path !== target) {
                    await rm(path, { force: true }).catch(() => undefined)
                }
            }
            return { bytesBefore, bytesAfter: newState.size, records: entries.length }
        })
    }

    /**
     * 统计段、存活/墓碑与字节数。
     *
     * @returns 存储统计
     */
    async stats(): Promise<PackStoreStats> {
        await this.open()
        const live = await this.listLive()
        let tombstones = 0
        let totalBytes = 0
        for (const segment of this.segments) {
            totalBytes += segment.size
            for (const entry of segment.entries.values()) {
                if (entry.deleted === true) {
                    tombstones += 1
                }
            }
        }
        return {
            segments: this.segments.length,
            liveKeys: live.length,
            tombstones,
            totalBytes,
            liveBytes: live.reduce((total, record) => total + record.length, 0),
        }
    }

    /**
     * 关闭存储：等待在途写入并释放 fd 池中的段句柄。
     *
     * @returns 无
     */
    async close(): Promise<void> {
        await this.writeChain.catch(() => undefined)
        for (const segment of this.segments) {
            await invalidateFdPool(segment.path)
        }
    }
}

/**
 * 打开一个新的 PackStore v2 实例。
 *
 * @param options 段前缀、种类与阈值
 * @returns 已打开的存储
 */
export async function openPackStoreV2(options: OpenPackStoreOptions): Promise<SegmentedPackStore> {
    const store = new SegmentedPackStore(options)
    await store.open()
    return store
}
