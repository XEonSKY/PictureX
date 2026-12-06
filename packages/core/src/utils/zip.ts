import { Buffer } from 'node:buffer'

/**
 * 最小 ZIP 写入与读取工具（store-only，不压缩）。
 *
 * Pixiv 导出只需要把几个 JSON 打成一个压缩包，本地不引入 jszip/archiver 这类依赖，
 * 因此这里实现 ZIP 规范里最小的一个子集：local file header、central directory、
 * EOCD 与 CRC32。不支持压缩、加密、ZIP64（单文件 ≥ 4GB）与多卷。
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
    /** 未压缩字节数（store-only 下与压缩后字节数相同） */
    readonly size: number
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

/** CRC32 查表，首次使用时生成。 */
let crcTable: Uint32Array | null = null

/**
 * 创建 CRC32 查表。
 *
 * @returns 256 项查表
 */
function buildCrcTable(): Uint32Array {
    const table = new Uint32Array(256)
    for (let index = 0; index < 256; index += 1) {
        let value = index
        for (let bit = 0; bit < 8; bit += 1) {
            value = (value & 1) === 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
        }
        table[index] = value >>> 0
    }
    return table
}

/**
 * 计算 CRC32。
 *
 * @param data 待计算字节
 * @returns 无符号 32 位 CRC
 */
export function crc32(data: Uint8Array): number {
    if (!crcTable) {
        crcTable = buildCrcTable()
    }
    const table = crcTable
    let crc = 0xffffffff
    for (let index = 0; index < data.length; index += 1) {
        crc = (table[(crc ^ data[index]!) & 0xff]! ^ (crc >>> 8)) >>> 0
    }
    return (crc ^ 0xffffffff) >>> 0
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

        const local = Buffer.alloc(30)
        local.writeUInt32LE(LOCAL_SIGNATURE, 0)
        local.writeUInt16LE(20, 4)
        local.writeUInt16LE(UTF8_FLAG, 6)
        local.writeUInt16LE(0, 8)
        local.writeUInt16LE(time, 10)
        local.writeUInt16LE(date, 12)
        local.writeUInt32LE(crc, 14)
        local.writeUInt32LE(data.length, 18)
        local.writeUInt32LE(data.length, 22)
        local.writeUInt16LE(name.length, 26)
        local.writeUInt16LE(0, 28)
        locals.push(local, name, data)

        const central = Buffer.alloc(46)
        central.writeUInt32LE(CENTRAL_SIGNATURE, 0)
        central.writeUInt16LE(20, 4)
        central.writeUInt16LE(20, 6)
        central.writeUInt16LE(UTF8_FLAG, 8)
        central.writeUInt16LE(0, 10)
        central.writeUInt16LE(time, 12)
        central.writeUInt16LE(date, 14)
        central.writeUInt32LE(crc, 16)
        central.writeUInt32LE(data.length, 20)
        central.writeUInt32LE(data.length, 24)
        central.writeUInt16LE(name.length, 28)
        central.writeUInt16LE(0, 30)
        central.writeUInt16LE(0, 32)
        central.writeUInt16LE(0, 34)
        central.writeUInt16LE(0, 36)
        central.writeUInt32LE(0, 38)
        central.writeUInt32LE(offset, 42)
        centrals.push(central, name)

        offset += local.length + name.length + data.length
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
            compressionMethod: buffer.readUInt16LE(position + 10),
            offset: buffer.readUInt32LE(position + 42),
        })
        position = nameStart + nameLength + extraLength + commentLength
    }
    return entries
}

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
    if (entry.compressionMethod !== 0) {
        throw new RangeError('只支持 store（不压缩）条目')
    }
    const nameLength = buffer.readUInt16LE(entry.offset + 26)
    const extraLength = buffer.readUInt16LE(entry.offset + 28)
    const start = entry.offset + 30 + nameLength + extraLength
    const end = start + entry.size
    if (end > buffer.length) {
        throw new RangeError('不是合法的 ZIP：条目内容越界')
    }
    return buffer.subarray(start, end)
}
