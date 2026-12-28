import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { readErrorCode } from '../util/error-code'
import { coreLogger } from '../util/logger'
import { LruMap } from '../util/lru'

/**
 * 已知文件内容 SHA-256 的持久 LRU 缓存。
 *
 * 预览导入会先对候选文件算哈希，随后正式导入又要复制这些文件。缓存按
 * 「绝对路径 + 大小 + 修改时间」记录摘要：预览算过的文件正式导入直接复用，
 * 源文件被改写后大小或 mtime 变化，自然回退到重新计算。
 *
 * 缓存是派生数据，放在数据根的 `cache/import-sha256.json`，不改变 `app.db`
 * 与相册库结构；文件损坏或写入失败只影响复用率，不影响导入正确性。
 */

/** 已知摘要条目上限；超限按最近使用淘汰，控制内存与落盘体积。 */
const maxCachedHashes = 8192

/** 缓存文件相对数据根的路径。 */
const cacheRelativePath = join('cache', 'import-sha256.json')

/** 文件格式版本；格式变化时旧文件直接忽略。 */
const cacheFormatVersion = 1

/** 单个数据根对应的内存态。 */
interface HashCacheState {
    /** 键为 `路径\u0000大小\u0000mtime`，值为十六进制 SHA-256 */
    readonly entries: LruMap<string, string>
    /** 是否有尚未落盘的变更 */
    dirty: boolean
}

/** 按缓存文件绝对路径缓存的内存态；读文件只在该数据根首次访问时发生。 */
const states = new Map<string, HashCacheState>()

/** 每个数据根的落盘队列：多个相册并发导入时保证先入队的快照先完成改名。 */
const flushChains = new Map<string, Promise<void>>()

/**
 * 计算缓存文件绝对路径。
 *
 * @param dataRoot 数据根（`app.db` 所在目录）
 * @returns 缓存文件绝对路径
 */
export function importSha256CachePath(dataRoot: string): string {
    return join(dataRoot, cacheRelativePath)
}

/**
 * 生成缓存键。
 *
 * @param path 文件绝对路径
 * @param size 字节数
 * @param mtimeMs 修改时间（毫秒）
 * @returns 缓存键
 */
function hashCacheKey(path: string, size: number, mtimeMs: number): string {
    return `${path}\u0000${String(size)}\u0000${String(mtimeMs)}`
}

/**
 * 读取缓存文件中的有效条目。
 *
 * 只接受字符串键与 64 位小写十六进制摘要；字段缺失、类型不符或 JSON 损坏时
 * 返回空表并记录一次告警，让缓存自然重建而不是阻断导入。
 *
 * @param file 缓存文件绝对路径
 * @returns 条目列表（旧到新）
 */
function readPersistedEntries(file: string): Array<[string, string]> {
    let text: string
    try {
        text = readFileSync(file, 'utf8')
    } catch (error) {
        if (readErrorCode(error) !== 'ENOENT') {
            coreLogger.warn('Import hash cache unreadable; rebuilding', {
                file,
                error: error instanceof Error ? error.message : String(error),
            })
        }
        return []
    }
    try {
        const parsed = JSON.parse(text) as {
            readonly version?: unknown
            readonly entries?: unknown
        }
        if (parsed.version !== cacheFormatVersion || !Array.isArray(parsed.entries)) {
            return []
        }
        const entries: Array<[string, string]> = []
        for (const item of parsed.entries) {
            if (!Array.isArray(item) || item.length !== 2) {
                continue
            }
            const key: unknown = item[0]
            const digest: unknown = item[1]
            if (typeof key !== 'string' || typeof digest !== 'string') {
                continue
            }
            if (!/^[0-9a-f]{64}$/.test(digest)) {
                continue
            }
            entries.push([key, digest])
        }
        return entries
    } catch (error) {
        coreLogger.warn('Import hash cache is corrupt; rebuilding', {
            file,
            error: error instanceof Error ? error.message : String(error),
        })
        return []
    }
}

/**
 * 获取（必要时首次加载）某数据根的内存缓存态。
 *
 * @param dataRoot 数据根
 * @returns 内存缓存态
 */
function loadState(dataRoot: string): HashCacheState {
    const file = importSha256CachePath(dataRoot)
    const existing = states.get(file)
    if (existing !== undefined) {
        return existing
    }
    const entries = new LruMap<string, string>({ maxEntries: maxCachedHashes })
    for (const [key, digest] of readPersistedEntries(file)) {
        entries.set(key, digest)
    }
    const state: HashCacheState = { entries, dirty: false }
    states.set(file, state)
    return state
}

/**
 * 查询已知内容哈希。
 *
 * @param dataRoot 数据根（`app.db` 所在目录）
 * @param path 文件绝对路径
 * @param size 文件字节数
 * @param mtimeMs 文件修改时间（毫秒）
 * @returns 已知 SHA-256；未命中或文件已变更时为 null
 */
export function lookupKnownSha256(
    dataRoot: string,
    path: string,
    size: number,
    mtimeMs: number,
): string | null {
    const state = loadState(dataRoot)
    return state.entries.get(hashCacheKey(path, size, mtimeMs)) ?? null
}

/**
 * 记录已知内容哈希（仅内存，等待 {@link flushKnownSha256Cache} 落盘）。
 *
 * @param dataRoot 数据根（`app.db` 所在目录）
 * @param path 文件绝对路径
 * @param size 文件字节数
 * @param mtimeMs 文件修改时间（毫秒）
 * @param sha256 十六进制 SHA-256
 * @returns 无
 */
export function rememberKnownSha256(
    dataRoot: string,
    path: string,
    size: number,
    mtimeMs: number,
    sha256: string,
): void {
    const state = loadState(dataRoot)
    state.entries.set(hashCacheKey(path, size, mtimeMs), sha256)
    state.dirty = true
}

/**
 * 把某数据根的已知哈希缓存原子落盘。
 *
 * 无变更时直接返回；先写同目录临时文件再改名替换，避免中途崩溃留下半截 JSON。
 * 写入失败会把缓存标回未落盘并抛出，调用方按派生数据处理（告警但不影响导入）。
 *
 * @param dataRoot 数据根（`app.db` 所在目录）
 * @returns 无
 * @throws {Error} 目录创建、写入或改名失败时抛出
 */
export function flushKnownSha256Cache(dataRoot: string): Promise<void> {
    const file = importSha256CachePath(dataRoot)
    const previous = flushChains.get(file) ?? Promise.resolve()
    // 排队期间若又有新的已知摘要写入，执行时快照会包含它们。
    const run = previous.catch(() => undefined).then(() => writeSha256Snapshot(file))
    flushChains.set(file, run)
    return run.finally(() => {
        if (flushChains.get(file) === run) {
            flushChains.delete(file)
        }
    })
}

/**
 * 把当前内存态快照原子写入缓存文件。
 *
 * @param file 缓存文件绝对路径
 * @returns 无
 * @throws {Error} 目录创建、写入或改名失败时抛出
 */
async function writeSha256Snapshot(file: string): Promise<void> {
    const state = states.get(file)
    if (state === undefined || !state.dirty) {
        return
    }
    state.dirty = false
    const payload = JSON.stringify({
        version: cacheFormatVersion,
        entries: [...state.entries.entries()],
    })
    const temporary = `${file}.${randomBytes(4).toString('hex')}.tmp`
    try {
        await mkdir(dirname(file), { recursive: true })
        await writeFile(temporary, payload, 'utf8')
        await rename(temporary, file)
    } catch (error) {
        state.dirty = true
        await rm(temporary, { force: true }).catch(() => undefined)
        throw error
    }
}

/**
 * 丢弃内存缓存态（保留磁盘文件），模拟进程重启后从磁盘重新加载。
 *
 * 仅供测试使用。
 *
 * @returns 无
 */
export function resetKnownSha256CacheForTests(): void {
    states.clear()
}
