import { copyFile, mkdir, readdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { readErrorCode } from '../data/util/error-code'

/** 复制数据目录树的参数。 */
export interface CopyDataTreeOptions {
    /** 源数据目录绝对路径 */
    readonly source: string
    /** 目标数据目录绝对路径 */
    readonly target: string
    /** 单文件遇到占用/权限错误时的重试次数，默认 3 */
    readonly retries?: number
    /** 重试间隔毫秒，默认 150 */
    readonly retryDelayMs?: number
}

/** 复制数据目录树的结果。 */
export interface CopyDataTreeResult {
    /** 成功复制的文件数 */
    readonly copied: number
    /** 最终被跳过的相对路径（占用或不可读） */
    readonly skipped: readonly string[]
    /**
     * 本次复制在目标根目录下创建的顶级条目名。
     *
     * 回滚只按这份清单删除，绝不递归清空整个目标目录：迁移失败后用户可能
     * 已经往目标里放了别的文件，那些文件没有出现在清单里，必须原样保留。
     */
    readonly createdRoots: readonly string[]
}

/** 可以硬跳过的锁文件名（整名匹配，小写）。 */
const transientFileNames: ReadonlySet<string> = new Set(['lockfile'])

/** 可以硬跳过的文件名前缀（小写），覆盖 Chromium 的 `SingletonLock` 等。 */
const transientFilePrefixes: readonly string[] = ['singleton']

/** 可以硬跳过的文件名后缀（小写），覆盖 SQLite 的 WAL/共享内存/回滚日志。 */
const transientFileSuffixes: readonly string[] = ['-wal', '-shm', '-journal', '.lock']

/** 数据库旁文件后缀：主库一起复制时才需要保留。 */
const databaseSidecarSuffixes: readonly string[] = ['-wal', '-shm']

/**
 * 判断路径是否为 SQLite 主库的 WAL/共享内存旁文件。
 *
 * 旁文件只有在主库同时被复制时才有意义：只搬主库会丢掉尚未 checkpoint 的提交。
 *
 * @param relativePath 相对源目录的路径
 * @returns 主库相对路径；不是旁文件时返回 null
 */
function databaseSidecarMain(relativePath: string): string | null {
    const normalized = relativePath.replaceAll('\\', '/')
    const lower = normalized.toLowerCase()
    const suffix = databaseSidecarSuffixes.find((item) => lower.endsWith(item))
    if (suffix === undefined) {
        return null
    }
    const main = normalized.slice(0, normalized.length - suffix.length)
    return main.toLowerCase().endsWith('.db') ? main : null
}

/** 单文件复制可以重试的错误码：文件被占用或暂时不可访问。 */
const retriableErrorCodes: ReadonlySet<string> = new Set(['EBUSY', 'EPERM', 'EACCES'])

/**
 * 判断相对路径是否为可硬跳过的锁/临时文件。
 *
 * 这些文件要么是进程间协调用的锁，要么是数据库的临时日志，
 * 复制既没有意义又经常被占用，直接跳过比反复重试更稳妥。
 * 路径统一按正斜杠、小写比较，兼容 Windows 与大小写混用的文件名。
 *
 * @param relativePath 相对源目录的路径
 * @returns 应跳过时返回 true
 */
export function isTransientDataPath(relativePath: string): boolean {
    const normalized = relativePath.replaceAll('\\', '/').toLowerCase()
    const name = normalized.slice(normalized.lastIndexOf('/') + 1)
    if (name.length === 0) {
        return false
    }
    if (transientFileNames.has(name)) {
        return true
    }
    if (transientFilePrefixes.some((prefix) => name.startsWith(prefix))) {
        return true
    }
    return transientFileSuffixes.some((suffix) => name.endsWith(suffix))
}

/**
 * 等待指定时长。
 *
 * @param ms 毫秒
 * @returns 计时结束后的 Promise
 */
async function delay(ms: number): Promise<void> {
    await new Promise<void>((resolveDelay) => {
        setTimeout(resolveDelay, ms)
    })
}

/**
 * 容错复制数据目录树。
 *
 * 手写递归遍历而不是用 `fs.cp`：迁移过程中 Chromium 会话文件与 SQLite 日志
 * 常常仍被占用，`fs.cp` 遇到一个 EBUSY 就会整体失败，使用户永远无法完成迁移。
 * 这里改为逐文件复制，锁文件直接跳过，占用文件重试后记入 `skipped` 并继续；
 * 其它错误（磁盘满、路径不存在等）不吞掉，直接向上抛出，由调用方映射为友好提示。
 *
 * @param options 复制参数
 * @returns 成功复制的文件数与最终跳过的相对路径
 * @throws {Error} 遇到非占用类错误（如 ENOSPC、ENOENT）时抛出
 */
export async function copyDataTree(options: CopyDataTreeOptions): Promise<CopyDataTreeResult> {
    const retries = Math.max(0, Math.trunc(options.retries ?? 3))
    const retryDelayMs = Math.max(0, options.retryDelayMs ?? 150)
    const skipped: string[] = []
    /** 目标根目录下由本次复制创建的条目。 */
    const createdRoots = new Set<string>()
    let copied = 0

    /**
     * 登记一个已创建条目：只记第一段路径。
     *
     * @param relativePath 相对源目录的路径
     * @returns 无
     */
    const markRoot = (relativePath: string): void => {
        const root = relativePath.split('/')[0]
        if (root !== undefined && root.length > 0) {
            createdRoots.add(root)
        }
    }

    /**
     * 复制单个文件，占用类错误按配置重试。
     *
     * @param relativePath 相对源目录的路径
     * @returns 最终复制成功返回 true，重试耗尽被跳过返回 false
     */
    const copySingleFile = async (relativePath: string): Promise<boolean> => {
        const sourcePath = join(options.source, relativePath)
        const targetPath = join(options.target, relativePath)
        for (let attempt = 0; attempt <= retries; attempt += 1) {
            try {
                // 覆盖语义：目标已存在同名文件时直接覆盖。
                await copyFile(sourcePath, targetPath)
                return true
            } catch (error) {
                const code = readErrorCode(error)
                if (!code || !retriableErrorCodes.has(code)) {
                    throw error
                }
                if (attempt === retries) {
                    return false
                }
                await delay(retryDelayMs)
            }
        }
        return false
    }

    /**
     * 递归复制一个目录。
     *
     * @param relativeDir 相对源目录的目录路径，空串表示根目录
     * @returns 无
     */
    const walk = async (relativeDir: string): Promise<void> => {
        const entries = await readdir(join(options.source, relativeDir), { withFileTypes: true })
        for (const entry of entries) {
            const relativePath =
                relativeDir.length > 0 ? `${relativeDir}/${entry.name}` : entry.name
            if (isTransientDataPath(relativePath)) {
                const main = databaseSidecarMain(relativePath)
                // 数据库旁文件跟随主库一起复制，否则未 checkpoint 的提交会丢。
                if (main === null || !existsSync(join(options.source, main))) {
                    continue
                }
            }
            if (entry.isDirectory()) {
                // 先登记再创建：中途失败时回滚清单也包含已创建的目录。
                markRoot(relativePath)
                await mkdir(join(options.target, relativePath), { recursive: true })
                await walk(relativePath)
                continue
            }
            // 符号链接可能指向数据目录之外或成为悬空目标：直接跳过，不跟随复制。
            if (entry.isSymbolicLink()) {
                skipped.push(relativePath)
                continue
            }
            markRoot(relativePath)
            if (await copySingleFile(relativePath)) {
                copied += 1
            } else {
                skipped.push(relativePath)
            }
        }
    }

    await mkdir(options.target, { recursive: true })
    await walk('')
    return { copied, skipped, createdRoots: [...createdRoots] }
}
