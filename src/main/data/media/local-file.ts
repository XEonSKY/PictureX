/**
 * 本地文件存在性与完整性校验。
 *
 * 数据根里的文件（app.db、cache/thumbs 下的 pack 文件、相册根携带的 tiny.pack 等）
 * 可能被用户手动删除、被磁盘写满截断、或被移动盘拔走。读取方一旦抛异常就会让
 * 封面/缩略图协议变成 INTERNAL，甚至在渲染层表现为整页异常。本模块把这类探测
 * 收敛为一套只读、永不抛错的判断，并提供「同一问题只记一次日志」的辅助函数，
 * 供缩略图读取、相册包读取、资产分析与导出复用，避免每个模块各写一份 try/catch。
 */
import { closeSync, openSync, readFileSync, readSync, statSync } from 'node:fs'
import { coreLogger } from '../util/logger'
import { PathMetaCache } from '../util/path-meta-cache'

/** 本地文件状态。 */
export type LocalFileState = 'ready' | 'missing' | 'empty' | 'invalid'

/** 本地文件期望条件。 */
export interface LocalFileExpectation {
    /** 最小字节数，默认 1（存在且非空即可） */
    readonly minBytes?: number
    /** 文件头必须逐字节匹配的魔数 */
    readonly magic?: Buffer
    /** 读取的头部字节数，默认取魔数长度 */
    readonly headBytes?: number
}

/** 本地文件探测结果。 */
export interface LocalFileInspection {
    /** 状态：就绪、缺失、空文件或内容不符合预期 */
    readonly state: LocalFileState
    /** 文件字节数；缺失时为 0 */
    readonly size: number
    /** 最后修改时间（毫秒）；缺失时为 0 */
    readonly mtimeMs: number
    /** 已读取的文件头；未要求读取或读取失败时为 null */
    readonly head: Buffer | null
}

/** 一次性日志的记录键上限，避免长会话无限增长。 */
const issueLogLimit = 256

/** 已记录过的问题键。 */
const loggedIssues = new Set<string>()
/** 文件探测缓存：同一路径/期望条件在短 TTL 内复用 stat+头段结果，写/删/改名由调用方失效。 */
const inspectionCache = new PathMetaCache<LocalFileInspection>({ maxEntries: 2048, ttlMs: 250 })

/**
 * 读取文件头若干字节。
 *
 * @param path 文件路径
 * @param length 需要的字节数
 * @returns 文件头；不足 length 或读取失败时为 null
 */
function readHead(path: string, length: number): Buffer | null {
    let fd: number | undefined
    try {
        fd = openSync(path, 'r')
        const head = Buffer.alloc(length)
        const read = readSync(fd, head, 0, length, 0)
        return read >= length ? head : head.subarray(0, read)
    } catch {
        return null
    } finally {
        if (fd !== undefined) {
            closeSync(fd)
        }
    }
}

/**
 * 探测本地文件的存在性与完整性，永不抛错。
 *
 * 目录、无权限、被占用等情况统一收敛为 missing；长度为 0 视为 empty；
 * 小于最小字节数或魔数不匹配视为 invalid（典型场景是写入中断留下的半截包）。
 *
 * @param path 文件绝对路径
 * @param expectation 期望条件
 * @returns 探测结果
 */
export function inspectLocalFile(
    path: string,
    expectation: LocalFileExpectation = {},
): LocalFileInspection {
    const cacheKey = `${path}\u0000${String(expectation.minBytes ?? 1)}\u0000${expectation.magic?.toString('hex') ?? ''}\u0000${String(expectation.headBytes ?? '')}`
    const cached = inspectionCache.get(cacheKey)
    if (cached !== undefined) {
        return { ...cached, head: cached.head === null ? null : Buffer.from(cached.head) }
    }
    const inspection = inspectLocalFileUncached(path, expectation)
    inspectionCache.set(cacheKey, inspection)
    return inspection
}

/**
 * 实际执行一次文件探测（不做缓存）。
 *
 * @param path 文件绝对路径
 * @param expectation 期望条件
 * @returns 探测结果
 */
function inspectLocalFileUncached(
    path: string,
    expectation: LocalFileExpectation,
): LocalFileInspection {
    let size: number
    let mtimeMs: number
    try {
        const stats = statSync(path)
        if (!stats.isFile()) {
            return { state: 'missing', size: 0, mtimeMs: 0, head: null }
        }
        size = stats.size
        mtimeMs = stats.mtimeMs
    } catch {
        return { state: 'missing', size: 0, mtimeMs: 0, head: null }
    }
    if (size === 0) {
        return { state: 'empty', size, mtimeMs, head: null }
    }
    const minBytes = expectation.minBytes ?? 1
    if (size < minBytes) {
        return { state: 'invalid', size, mtimeMs, head: null }
    }
    if (!expectation.magic) {
        return { state: 'ready', size, mtimeMs, head: null }
    }
    const headBytes = expectation.headBytes ?? expectation.magic.length
    const head = readHead(path, Math.max(headBytes, expectation.magic.length))
    if (!head || head.length < expectation.magic.length) {
        return { state: 'invalid', size, mtimeMs, head: null }
    }
    if (!head.subarray(0, expectation.magic.length).equals(expectation.magic)) {
        return { state: 'invalid', size, mtimeMs, head }
    }
    return { state: 'ready', size, mtimeMs, head }
}

/**
 * 判断本地文件是否可读且满足期望条件。
 *
 * @param path 文件绝对路径
 * @param expectation 期望条件
 * @returns 是否可直接读取
 */
export function isLocalFileReady(path: string, expectation: LocalFileExpectation = {}): boolean {
    return inspectLocalFile(path, expectation).state === 'ready'
}

/**
 * 读取本地文件，失败或超过体积上限时返回 null。
 *
 * 适合清单、索引这类小文件；大文件请走流式读取。读取失败不在这里打日志，
 * 由调用方用 {@link logLocalFileIssueOnce} 统一记录，避免重复刷屏。
 *
 * @param path 文件绝对路径
 * @param maxBytes 允许的最大字节数，默认 16MB
 * @returns 文件内容；缺失、不可读或超限时为 null
 */
export function readLocalFileSafely(path: string, maxBytes = 16 * 1024 * 1024): Buffer | null {
    try {
        const stats = statSync(path)
        if (!stats.isFile() || stats.size > maxBytes) {
            return null
        }
        return readFileSync(path)
    } catch {
        return null
    }
}

/**
 * 记录一次本地文件问题日志，同一键只记一次。
 *
 * 日志键由调用方决定（例如「thumbs:缓存根|档位」），这样整册导入、
 * 整页缩略图请求都只会留下一条警告，不会把日志刷满。
 *
 * @param key 去重键
 * @param message 日志正文
 * @param detail 附加信息，例如路径或状态
 * @returns 是否实际写入日志
 */
export function logLocalFileIssueOnce(key: string, message: string, detail?: unknown): boolean {
    if (loggedIssues.has(key)) {
        return false
    }
    if (loggedIssues.size >= issueLogLimit) {
        const oldest = loggedIssues.values().next().value
        if (oldest !== undefined) {
            loggedIssues.delete(oldest)
        }
    }
    loggedIssues.add(key)
    coreLogger.warn(message, detail)
    return true
}

/**
 * 清空一次性日志记录，仅用于测试隔离。
 *
 * @returns 无
 */
export function resetLocalFileIssueLog(): void {
    loggedIssues.clear()
    inspectionCache.invalidate()
}

/**
 * 主动失效文件探测缓存；写/删/改名路径调用，避免 TTL 窗口内读到旧状态。
 *
 * @param pathPrefix 文件或目录前缀；省略时清空全部
 * @returns 无
 */
export function invalidateLocalFileInspectionCache(pathPrefix?: string): void {
    inspectionCache.invalidate(pathPrefix)
}
