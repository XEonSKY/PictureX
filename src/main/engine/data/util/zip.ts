import { crc32 as zlibCrc32, deflateRawSync, inflateRawSync } from 'node:zlib'
import { Buffer } from 'node:buffer'

/**
 * 最小 ZIP 写入与读取工具（deflate 压缩）。
 *
 * Pixiv 导出只需要把几个 JSON 打成一个压缩包，本地不引入 jszip/archiver 这类依赖，
 * 因此这里实现 ZIP 规范里最小的一个子集：local file header、central directory、
 * EOCD 与 CRC32；压缩直接用 Node 内置的 raw deflate。不支持加密、ZIP64 与多卷。
 */

/** ZIP 写入条目。 */
export interface ZipEntryInput {
    /** 条目名，使用正斜杠分隔，UTF-8 编码 */
    readonly name: string
    /** 条目内容，原样存储不压缩 */
    readonly data: Uint8Array
}

/** ZIP 条目元数据（读取结果）。 */
export interface ZipEntryInfo {
    /** 条目名 */
    readonly name: string
    /** 内容的 CRC32 */
    readonly crc32: number
    /** 未压缩字节数 */
    readonly size: number
    /** 压缩后字节数；store 条目与 size 相同 */
    readonly compressedSize: number
    /** 压缩方式，0 表示 store */
    readonly compressionMethod: number
    /** local file header 在文件中的偏移 */
    readonly offset: number
}

/** local file header 签名。 */
const LOCAL_SIGNATURE = 0x04034b50

/** central directory 文件头签名。 */
const CENTRAL_SIGNATURE = 0x02014b50

/** EOCD 签名。 */
const EOCD_SIGNATURE = 0x06054b50

/** 通用标志位：文件名按 UTF-8 编码。 */
const UTF8_FLAG = 0x0800

/**
 * 计算 CRC32。
 *
 * @param data 待计算字节
 * @returns 无符号 32 位 CRC
 */
export function crc32(data: Uint8Array): number {
    // 与缩略图 pack 共用原生实现，避免两份手写查表逻辑漂移。
    return zlibCrc32(data) >>> 0
}

/**
 * 把时间转换为 ZIP 使用的 DOS 时间与日期。
 *
 * @param date 修改时间
 * @returns time 与 date 两个 16 位字段
 */
function toDosDateTime(date: Date): { time: number; date: number } {
    const year = Math.max(1980, date.getFullYear())
    return {
        time:
            (Math.min(23, date.getHours()) << 11) |
            (Math.min(59, date.getMinutes()) << 5) |
            Math.min(29, Math.floor(date.getSeconds() / 2)),
        date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
    }
}

/**
 * 生成 store-only 的 ZIP 字节。
 *
 * @param entries 条目列表，顺序即条目顺序
 * @param modifiedAt 条目修改时间，默认当前时间
 * @returns ZIP 文件字节
 * @throws {RangeError} 条目名过长、条目过多或体积超过 4GB 时抛出
 */
export function createZip(
    entries: readonly ZipEntryInput[],
    modifiedAt: Date = new Date(),
): Buffer {
    if (entries.length > 0xffff) {
        throw new RangeError('ZIP 条目数量超过上限')
    }
    const { time, date } = toDosDateTime(modifiedAt)
    const locals: Buffer[] = []
    const centrals: Buffer[] = []
    let offset = 0
    for (const entry of entries) {
        const name = Buffer.from(entry.name, 'utf8')
        if (name.length > 0xffff) {
            throw new RangeError('ZIP 条目名过长')
        }
        const data = Buffer.from(entry.data)
        if (data.length > 0xffffffff || offset > 0xffffffff) {
            throw new RangeError('ZIP 条目体积超过 4GB，当前实现不支持 ZIP64')
        }
        const crc = crc32(data)
        // JSON 导出体积主要由重复字段名构成，deflate 通常能压到三成左右。
        // 压缩后反而更大时回退 store，避免为极短内容付额外的头开销。
        const deflated = deflateRawSync(data)
        const store = deflated.length >= data.length
        const payload = store ? data : deflated
        const method = store ? 0 : 8

        const local = Buffer.alloc(30)
        local.writeUInt32LE(LOCAL_SIGNATURE, 0)
        local.writeUInt16LE(20, 4)
        local.writeUInt16LE(UTF8_FLAG, 6)
        local.writeUInt16LE(method, 8)
        local.writeUInt16LE(time, 10)
        local.writeUInt16LE(date, 12)
        local.writeUInt32LE(crc, 14)
        local.writeUInt32LE(payload.length, 18)
        local.writeUInt32LE(data.length, 22)
        local.writeUInt16LE(name.length, 26)
        local.writeUInt16LE(0, 28)
        locals.push(local, name, payload)

        const central = Buffer.alloc(46)
        central.writeUInt32LE(CENTRAL_SIGNATURE, 0)
        central.writeUInt16LE(20, 4)
        central.writeUInt16LE(20, 6)
        central.writeUInt16LE(UTF8_FLAG, 8)
        central.writeUInt16LE(method, 10)
        central.writeUInt16LE(time, 12)
        central.writeUInt16LE(date, 14)
        central.writeUInt32LE(crc, 16)
        central.writeUInt32LE(payload.length, 20)
        central.writeUInt32LE(data.length, 24)
        central.writeUInt16LE(name.length, 28)
        central.writeUInt16LE(0, 30)
        central.writeUInt16LE(0, 32)
        central.writeUInt16LE(0, 34)
        central.writeUInt16LE(0, 36)
        central.writeUInt32LE(0, 38)
        central.writeUInt32LE(offset, 42)
        centrals.push(central, name)

        offset += local.length + name.length + payload.length
    }
    const centralBytes = Buffer.concat(centrals)
    if (offset > 0xffffffff || centralBytes.length > 0xffffffff) {
        throw new RangeError('ZIP 文件体积超过 4GB，当前实现不支持 ZIP64')
    }
    const eocd = Buffer.alloc(22)
    eocd.writeUInt32LE(EOCD_SIGNATURE, 0)
    eocd.writeUInt16LE(0, 4)
    eocd.writeUInt16LE(0, 6)
    eocd.writeUInt16LE(entries.length, 8)
    eocd.writeUInt16LE(entries.length, 10)
    eocd.writeUInt32LE(centralBytes.length, 12)
    eocd.writeUInt32LE(offset, 16)
    eocd.writeUInt16LE(0, 20)
    return Buffer.concat([...locals, centralBytes, eocd])
}

/**
 * 把 Uint8Array 转成可随机读取的 Buffer 视图，不复制底层内存。
 *
 * @param bytes 原始字节
 * @returns Buffer 视图
 */
function viewOf(bytes: Uint8Array): Buffer {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}

/**
 * 查找 EOCD 记录位置。
 *
 * @param zip ZIP 字节
 * @returns EOCD 偏移；找不到时返回 -1
 */
function findEocd(zip: Buffer): number {
    const earliest = Math.max(0, zip.length - 22 - 0xffff)
    for (let position = zip.length - 22; position >= earliest; position -= 1) {
        if (zip.readUInt32LE(position) === EOCD_SIGNATURE) {
            return position
        }
    }
    return -1
}

/**
 * 解析 ZIP 的条目表。
 *
 * 只读取 central directory，不校验条目内容；配合 {@link readZipEntry} 可做完整校验。
 *
 * @param zip ZIP 字节
 * @returns 条目元数据列表
 * @throws {RangeError} 不是合法 ZIP 或 central directory 损坏时抛出
 */
export function readZipEntries(zip: Uint8Array): ZipEntryInfo[] {
    const buffer = viewOf(zip)
    const eocd = findEocd(buffer)
    if (eocd < 0) {
        throw new RangeError('不是合法的 ZIP：缺少 EOCD 记录')
    }
    const count = buffer.readUInt16LE(eocd + 10)
    const directoryOffset = buffer.readUInt32LE(eocd + 16)
    if (directoryOffset > buffer.length) {
        throw new RangeError('不是合法的 ZIP：central directory 越界')
    }
    const entries: ZipEntryInfo[] = []
    let position = directoryOffset
    for (let index = 0; index < count; index += 1) {
        if (position + 46 > buffer.length || buffer.readUInt32LE(position) !== CENTRAL_SIGNATURE) {
            throw new RangeError('不是合法的 ZIP：central directory 条目损坏')
        }
        const nameLength = buffer.readUInt16LE(position + 28)
        const extraLength = buffer.readUInt16LE(position + 30)
        const commentLength = buffer.readUInt16LE(position + 32)
        const nameStart = position + 46
        const name = buffer.subarray(nameStart, nameStart + nameLength).toString('utf8')
        entries.push({
            name,
            crc32: buffer.readUInt32LE(position + 16),
            size: buffer.readUInt32LE(position + 24),
            compressedSize: buffer.readUInt32LE(position + 20),
            compressionMethod: buffer.readUInt16LE(position + 10),
            offset: buffer.readUInt32LE(position + 42),
        })
        position = nameStart + nameLength + extraLength + commentLength
    }
    return entries
}

/** 单个条目解压后的体积上限，防 zip 炸弹（ENG-24）。 */
const MAX_ZIP_ENTRY_BYTES = 256 * 1024 * 1024

/**
 * 读取单个条目的内容。
 *
 * @param zip ZIP 字节
 * @param entry 条目元数据
 * @returns 条目内容
 * @throws {RangeError} 条目偏移越界、使用压缩或方法不支持时抛出
 */
export function readZipEntry(zip: Uint8Array, entry: ZipEntryInfo): Buffer {
    const buffer = viewOf(zip)
    if (entry.offset + 30 > buffer.length) {
        throw new RangeError('不是合法的 ZIP：local file header 越界')
    }
    if (buffer.readUInt32LE(entry.offset) !== LOCAL_SIGNATURE) {
        throw new RangeError('不是合法的 ZIP：local file header 损坏')
    }
    if (entry.compressionMethod !== 0 && entry.compressionMethod !== 8) {
        throw new RangeError('只支持 store 与 deflate 条目')
    }
    if (entry.size > MAX_ZIP_ENTRY_BYTES) {
        throw new RangeError('ZIP 条目解压后体积超过上限')
    }
    const nameLength = buffer.readUInt16LE(entry.offset + 26)
    const extraLength = buffer.readUInt16LE(entry.offset + 28)
    const start = entry.offset + 30 + nameLength + extraLength
    const end = start + entry.compressedSize
    if (end > buffer.length) {
        throw new RangeError('不是合法的 ZIP：条目内容越界')
    }
    const payload = buffer.subarray(start, end)
    const output =
        entry.compressionMethod === 0
            ? Buffer.from(payload)
            : inflateRawSync(payload, { maxOutputLength: Math.max(entry.size, 1) })
    // 校验声明大小与 CRC32：避免异常/构造的 ZIP 解出与元数据不符的内容（ENG-24）。
    if (entry.size > 0 && output.length !== entry.size) {
        throw new RangeError('不是合法的 ZIP：解压大小与声明不符')
    }
    if (zlibCrc32(output) >>> 0 !== entry.crc32 >>> 0) {
        throw new RangeError('不是合法的 ZIP：CRC32 校验失败')
    }
    return output
}
