import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { readFile, readdir, stat as statAsync } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { gunzipSync } from 'node:zlib'
import {
    AppError,
    type LogFileContent,
    type LogFileEntry,
    type LogFileList,
} from '../../renderer/contracts'
import { isEngineLogFileName } from './log-rotation'

/**
 * 尾部读取的默认行数。
 *
 * 与 `readLogFileRoute` 的默认值保持一致，避免路由层再重复一份常量。
 */
const LOG_TAIL_DEFAULT_LINES = 500

/**
 * 尾部读取允许的最大行数。
 *
 * 前端可传更小的值，超过该上限时按上限截断，防止一次拉取整包日志。
 */
const LOG_TAIL_MAX_LINES = 2000

/** gzip 归档解压上限：防止损坏或恶意构造的归档解压成超大内存。 */
const MAX_LOG_UNZIP_BYTES = 64 * 1024 * 1024

/**
 * 把请求的行数收敛到 `[1, LOG_TAIL_MAX_LINES]`。
 *
 * @param value 调用方传入的行数
 * @returns 合法的行数
 */
function clampTailLines(value: number | undefined): number {
    if (value === undefined || !Number.isFinite(value)) {
        return LOG_TAIL_DEFAULT_LINES
    }
    const lines = Math.trunc(value)
    if (lines < 1) {
        return 1
    }
    if (lines > LOG_TAIL_MAX_LINES) {
        return LOG_TAIL_MAX_LINES
    }
    return lines
}

/**
 * 读取日志目录内的引擎日志文件清单。
 *
 * 只收 {@link isEngineLogFileName} 认可的命名（含 `.gz` 轮转归档），旧 `engine.log` 忽略；
 * 目录不存在或不可读时返回空列表而不抛错，单个文件读取失败时跳过该文件。
 *
 * @param logDir 日志目录
 * @returns 目录绝对路径与按 `modifiedAt` 从新到旧排序的文件列表
 */
export function listLogFiles(logDir: string): LogFileList {
    const dir = resolve(logDir)
    let names: string[]
    try {
        names = readdirSync(dir)
    } catch {
        return { dir, items: [] }
    }
    const items: LogFileEntry[] = []
    for (const name of names) {
        if (!isEngineLogFileName(name)) {
            continue
        }
        try {
            const stat = statSync(join(dir, name))
            if (!stat.isFile()) {
                continue
            }
            items.push({
                name,
                bytes: stat.size,
                modifiedAt: Math.trunc(stat.mtimeMs),
            })
        } catch {
            // 文件在遍历期间被轮转清理时跳过，不影响其余条目
        }
    }
    items.sort((left, right) => {
        if (left.modifiedAt !== right.modifiedAt) {
            return right.modifiedAt - left.modifiedAt
        }
        return left.name.localeCompare(right.name)
    })
    return { dir, items }
}

/**
 * 异步读取日志目录清单，避免在主进程同步遍历与 stat。
 *
 * @param logDir 日志目录
 * @returns 目录绝对路径与按 `modifiedAt` 从新到旧排序的文件列表
 */
export async function listLogFilesAsync(logDir: string): Promise<LogFileList> {
    const dir = resolve(logDir)
    let names: string[]
    try {
        names = await readdir(dir)
    } catch {
        return { dir, items: [] }
    }
    const items: LogFileEntry[] = []
    for (const name of names) {
        if (!isEngineLogFileName(name)) {
            continue
        }
        try {
            const info = await statAsync(join(dir, name))
            if (!info.isFile()) {
                continue
            }
            items.push({
                name,
                bytes: info.size,
                modifiedAt: Math.trunc(info.mtimeMs),
            })
        } catch {
            // 文件在遍历期间被轮转清理时跳过，不影响其余条目
        }
    }
    items.sort((left, right) => {
        if (left.modifiedAt !== right.modifiedAt) {
            return right.modifiedAt - left.modifiedAt
        }
        return left.name.localeCompare(right.name)
    })
    return { dir, items }
}

/**
 * 校验并解析日志文件名对应的磁盘路径。
 *
 * 两道防线：文件名必须命中引擎日志命名规则（天然排除路径分隔符），
 * 解析后的绝对路径还必须仍在 `logDir` 之内。
 *
 * @param dir 已解析的日志目录绝对路径
 * @param name 日志文件名
 * @returns 目标文件绝对路径
 * @throws {AppError} 文件名非法或越出日志目录时抛出 BAD_REQUEST
 */
function resolveLogPath(dir: string, name: string): string {
    if (!isEngineLogFileName(name)) {
        throw new AppError('BAD_REQUEST', '日志文件名非法')
    }
    const target = resolve(dir, name)
    if (target !== join(dir, name) || !target.startsWith(dir + sep)) {
        throw new AppError('BAD_REQUEST', '日志文件路径越界')
    }
    return target
}

/**
 * 按行切分日志文本，去掉行尾 `\r` 与文件末尾的空行。
 *
 * @param text 完整文本
 * @returns 文本行，保持文件内顺序
 */
function splitLogLines(text: string): string[] {
    if (text.length === 0) {
        return []
    }
    const lines = text.split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line))
    if (lines.length > 0 && lines[lines.length - 1] === '') {
        lines.pop()
    }
    return lines
}

/**
 * 读取单个引擎日志文件的尾部若干行。
 * 校验文件名与路径边界后整读再切行（体积轮转保证单文件 ≤ 10MB）；`.gz` 用 gunzipSync 解压，
 * 返回的 `bytes` 始终是磁盘上的压缩后字节数。
 *
 * @param logDir 日志目录
 * @param name 日志文件名，必须命中引擎日志命名规则
 * @param maxLines 需要返回的行数，默认 500，超出范围时收敛到 1..2000
 * @returns 文件名、磁盘字节数、按时间正序的文本行与是否因截断而丢弃了更早的行
 * @throws {AppError} 文件名非法或越出日志目录、gzip 损坏时抛出 BAD_REQUEST
 * @throws {AppError} 文件不存在时抛出 NOT_FOUND
 */
export function readLogFileTail(logDir: string, name: string, maxLines?: number): LogFileContent {
    const dir = resolve(logDir)
    const target = resolveLogPath(dir, name)
    if (!existsSync(target)) {
        throw new AppError('NOT_FOUND', '日志文件不存在')
    }
    let bytes: number
    try {
        const stat = statSync(target)
        if (!stat.isFile()) {
            throw new AppError('NOT_FOUND', '日志文件不存在')
        }
        bytes = stat.size
    } catch (error) {
        if (error instanceof AppError) {
            throw error
        }
        throw new AppError('NOT_FOUND', '日志文件不存在')
    }
    const raw = readFileSync(target)
    let text: string
    if (name.endsWith('.gz')) {
        try {
            text = gunzipSync(raw, { maxOutputLength: MAX_LOG_UNZIP_BYTES }).toString('utf8')
        } catch {
            throw new AppError('BAD_REQUEST', '日志文件解压失败')
        }
    } else {
        text = raw.toString('utf8')
    }
    const lines = splitLogLines(text)
    const limit = clampTailLines(maxLines)
    const truncated = lines.length > limit
    return {
        name,
        bytes,
        lines: truncated ? lines.slice(lines.length - limit) : lines,
        truncated,
    }
}

/**
 * 异步读取单个引擎日志文件的尾部若干行。
 *
 * 文件读取与 gzip 解压都在线程池执行，不阻塞主进程事件循环；返回结构同步版本一致。
 *
 * @param logDir 日志目录
 * @param name 日志文件名，必须命中引擎日志命名规则
 * @param maxLines 需要返回的行数，默认 500，超出范围时收敛到 1..2000
 * @returns 文件名、磁盘字节数、按时间正序的文本行与是否因截断而丢弃了更早的行
 * @throws {AppError} 文件名非法或越出日志目录、gzip 损坏时抛出 BAD_REQUEST
 * @throws {AppError} 文件不存在时抛出 NOT_FOUND
 */
export async function readLogFileTailAsync(
    logDir: string,
    name: string,
    maxLines?: number,
): Promise<LogFileContent> {
    const dir = resolve(logDir)
    const target = resolveLogPath(dir, name)
    let bytes: number
    try {
        const info = await statAsync(target)
        if (!info.isFile()) {
            throw new AppError('NOT_FOUND', '日志文件不存在')
        }
        bytes = info.size
    } catch (error) {
        if (error instanceof AppError) {
            throw error
        }
        throw new AppError('NOT_FOUND', '日志文件不存在')
    }
    const raw = await readFile(target)
    let text: string
    if (name.endsWith('.gz')) {
        try {
            const { gunzip } = await import('node:zlib')
            const { promisify } = await import('node:util')
            text = (
                await promisify(gunzip)(raw, { maxOutputLength: MAX_LOG_UNZIP_BYTES })
            ).toString('utf8')
        } catch {
            throw new AppError('BAD_REQUEST', '日志文件解压失败')
        }
    } else {
        text = raw.toString('utf8')
    }
    const lines = splitLogLines(text)
    const limit = clampTailLines(maxLines)
    const truncated = lines.length > limit
    return {
        name,
        bytes,
        lines: truncated ? lines.slice(lines.length - limit) : lines,
        truncated,
    }
}
