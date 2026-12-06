/** 向量缓存目录，相对相册根目录。 */
export const VECTOR_CACHE_DIR = 'metadata/vectors'

/** 向量缓存清单文件名。 */
export const VECTOR_CACHE_MANIFEST = 'manifest.json'

/** 默认每个块包含的向量条数。 */
export const DEFAULT_CHUNK_SIZE = 4096

/** 向量块魔数。 */
const VECTOR_CHUNK_MAGIC = 'PXV1'

/** 向量块格式版本。 */
const VECTOR_CHUNK_VERSION = 1

/** 向量块头长度：魔数 4 + 版本 1 + 量化代码 1 + 维度 2 + 条数 4。 */
const VECTOR_CHUNK_HEADER_SIZE = 12

/** 向量块文件名的格式。 */
const CHUNK_FILE_PATTERN = /^chunk-[0-9a-f]{16}\.bin$/

/** 单个量化方式的编码信息。 */
interface QuantInfo {
    /** 块头中的量化代码 */
    readonly code: number
    /** 单个向量元素的字节数 */
    readonly elementBytes: number
}

/** 量化名称到编码信息。 */
const quantInfos = new Map<string, QuantInfo>([
    ['int8', { code: 0x69, elementBytes: 1 }],
    ['f32', { code: 0x66, elementBytes: 4 }],
])

/** 量化代码到名称。 */
const quantNames = new Map<number, string>([
    [0x69, 'int8'],
    [0x66, 'f32'],
])

/** 向量块中的单个条目。 */
export interface VectorChunkEntry {
    /** 资产序号 */
    seq: number
    /** 向量原始字节；int8 为 dim 字节，f32 为 dim * 4 字节 */
    vec: Uint8Array
}

/** 向量缓存清单。 */
export interface VectorCacheManifest {
    /** 清单版本，固定为 1 */
    version: 1
    /** 向量模型标识 */
    modelId: string
    /** 向量维度 */
    dim: number
    /** 量化方式，如 int8、f32 */
    quant: string
    /** 预处理描述 */
    preprocess: string
    /** 标签集合版本 */
    labelSetVersion: number
    /** 每块期望条数 */
    chunkSize: number
    /** 导出时间，毫秒时间戳 */
    updatedAt: number
    /** 块列表 */
    blocks: {
        /** 块文件名 */
        file: string
        /** 块内容 SHA-256 */
        sha256: string
        /** 块内首个资产序号 */
        firstSeq: number
        /** 块内条目数 */
        count: number
    }[]
}

/** 编码向量块参数。 */
export interface EncodeVectorChunkOptions {
    /** 量化方式；支持 int8 与 f32 */
    quant: string
    /** 向量维度 */
    dim: number
    /** 条目列表，资产序号必须唯一 */
    entries: readonly VectorChunkEntry[]
}

/** 解码后的向量块。 */
export interface DecodedVectorChunk {
    /** 量化方式 */
    quant: string
    /** 向量维度 */
    dim: number
    /** 条目列表 */
    entries: VectorChunkEntry[]
}

/**
 * 判断文件名是否为合法的向量块文件。
 *
 * @param file 文件名
 * @returns 合法返回 true
 */
export function isVectorChunkFile(file: string): boolean {
    return CHUNK_FILE_PATTERN.test(file)
}

/**
 * 把向量条目编码为块文件字节。
 *
 * 块头为小端序：魔数 PXV1、版本 u8、量化代码 u8、维度 u16、条数 u32，
 * 之后依次是每条目的资产序号 u32 与定长向量字节。
 *
 * @param options 编码参数
 * @returns 块文件字节
 * @throws {RangeError} 量化方式、维度或条目非法时抛出
 * @throws {Error} 资产序号重复时抛出
 */
export function encodeVectorChunk(options: EncodeVectorChunkOptions): Buffer {
    const { quant, dim, entries } = options
    const info = quantInfos.get(quant)
    if (!info) {
        throw new RangeError(`不支持的量化方式：${quant}`)
    }
    if (!Number.isInteger(dim) || dim <= 0 || dim > 0xffff) {
        throw new RangeError('向量维度必须是 1 到 65535 之间的整数')
    }
    if (entries.length > 0xffffffff) {
        throw new RangeError('向量块条目过多')
    }
    const vectorBytes = dim * info.elementBytes
    const buffer = Buffer.alloc(VECTOR_CHUNK_HEADER_SIZE + entries.length * (4 + vectorBytes))
    buffer.write(VECTOR_CHUNK_MAGIC, 0, 'ascii')
    buffer.writeUInt8(VECTOR_CHUNK_VERSION, 4)
    buffer.writeUInt8(info.code, 5)
    buffer.writeUInt16LE(dim, 6)
    buffer.writeUInt32LE(entries.length, 8)

    const seen = new Set<number>()
    let offset = VECTOR_CHUNK_HEADER_SIZE
    for (const entry of entries) {
        if (!Number.isInteger(entry.seq) || entry.seq < 0 || entry.seq > 0xffffffff) {
            throw new RangeError(`资产序号非法：${String(entry.seq)}`)
        }
        if (seen.has(entry.seq)) {
            throw new Error(`向量块包含重复的资产序号：${String(entry.seq)}`)
        }
        seen.add(entry.seq)
        if (entry.vec.length !== vectorBytes) {
            throw new RangeError(
                `向量字节长度应为 ${String(vectorBytes)}，实际为 ${String(entry.vec.length)}`,
            )
        }
        buffer.writeUInt32LE(entry.seq, offset)
        buffer.set(entry.vec, offset + 4)
        offset += 4 + vectorBytes
    }
    return buffer
}

/**
 * 解码块文件字节为向量条目。
 *
 * @param buffer 块文件字节
 * @returns 解码后的向量块
 * @throws {Error} 魔数、版本、量化代码、长度或序号非法时抛出
 */
export function decodeVectorChunk(buffer: Buffer): DecodedVectorChunk {
    if (buffer.length < VECTOR_CHUNK_HEADER_SIZE) {
        throw new Error('向量块长度不足')
    }
    if (buffer.toString('ascii', 0, 4) !== VECTOR_CHUNK_MAGIC) {
        throw new Error('向量块魔数不匹配')
    }
    const version = buffer.readUInt8(4)
    if (version !== VECTOR_CHUNK_VERSION) {
        throw new Error(`不支持的向量块版本：${String(version)}`)
    }
    const quant = quantNames.get(buffer.readUInt8(5))
    if (!quant) {
        throw new Error('向量块量化代码非法')
    }
    const info = quantInfos.get(quant)
    if (!info) {
        throw new Error('向量块量化信息缺失')
    }
    const dim = buffer.readUInt16LE(6)
    if (dim === 0) {
        throw new Error('向量维度不能为 0')
    }
    const count = buffer.readUInt32LE(8)
    const entryBytes = 4 + dim * info.elementBytes
    if (buffer.length !== VECTOR_CHUNK_HEADER_SIZE + count * entryBytes) {
        throw new Error('向量块长度与头部不一致')
    }

    const entries: VectorChunkEntry[] = []
    const seen = new Set<number>()
    let offset = VECTOR_CHUNK_HEADER_SIZE
    for (let index = 0; index < count; index += 1) {
        const seq = buffer.readUInt32LE(offset)
        if (seen.has(seq)) {
            throw new Error(`向量块包含重复的资产序号：${String(seq)}`)
        }
        seen.add(seq)
        entries.push({
            seq,
            vec: new Uint8Array(buffer.subarray(offset + 4, offset + entryBytes)),
        })
        offset += entryBytes
    }
    return { quant, dim, entries }
}
