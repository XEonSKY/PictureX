import { createWriteStream, mkdirSync } from 'node:fs'
import type { WriteStream } from 'node:fs'
import { readdir, stat, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { formatLogValue } from '../data/util'
import { composeConsoleLine, formatConsoleClock, resolveLogModule } from '../system/log-format'

/**
 * 主进程与控制台统一的日志。
 *
 * 控制台输出单行可读格式并按级别着色（仅 TTY），文件按天写入
 * `<数据目录>/logs/desktop-YYYY-MM-DD.log`（每行一条 JSON，不带 ANSI 颜色），保留最近 14 天。
 * 数据目录未知时日志先缓存，配置后补写，保证启动早期输出不丢。
 *
 * 文件写入走 `createWriteStream` 缓冲、非阻塞主进程事件循环；为兼顾崩溃诊断，
 * 错误级立即落盘、正常级定时 flush、进程退出前再 flush 一次。
 */

/** 日志级别。 */
type MainLogLevel = 'debug' | 'info' | 'warn' | 'error'

/** 与 pino 对齐的级别数值，方便日志查看器统一解析。 */
const levelNumbers: Record<MainLogLevel, number> = {
    debug: 20,
    info: 30,
    warn: 40,
    error: 50,
}

/** 级别标签与颜色（颜色仅用于控制台）。 */
const levelStyles: Record<MainLogLevel, { label: string; color: string }> = {
    debug: { label: 'DEBUG', color: '\u001b[90m' },
    info: { label: 'INFO', color: '\u001b[36m' },
    warn: { label: 'WARN', color: '\u001b[33m' },
    error: { label: 'ERROR', color: '\u001b[31m' },
}

/** 重置 ANSI。 */
const ansiReset = '\u001b[0m'

/** 日志保留天数。 */
const retentionDays = 14

/** 配置前的缓存上限，避免启动异常时无限堆积。 */
const maxPending = 200

/** 缓冲日志定时落盘间隔，毫秒。 */
const flushIntervalMs = 2000

/** 日志目录；null 表示尚未配置。 */
let logDirectory: string | null = null
/** 配置前缓存的日志条目：保留控制台文本与 JSON 行，配置后按原级别补写。 */
const pending: LogEntry[] = []
/** 当前写入流；跨天或失败时重建。 */
let stream: WriteStream | null = null
/** 当前写入流对应的本地日期，跨天时换文件。 */
let streamDate = ''
/** 定时落盘句柄。 */
let flushTimer: ReturnType<typeof setInterval> | null = null

/** 一条已格式化的日志：控制台文本与 JSON 文件行。 */
interface LogEntry {
    /** 级别，错误级用于同步追加落盘判定 */
    readonly level: MainLogLevel
    /** 控制台单行文本（TTY 下带颜色） */
    readonly consoleLine: string
    /** 日志文件中的 JSON 行（无颜色、无 ANSI 转义） */
    readonly fileLine: string
}

/**
 * 整理附加信息：错误对象展开成 error/stack，普通对象保留键值，原始值收进 detail。
 *
 * `module` 由独立字段承载，不混进附加字段，避免与解析出的模块名冲突。
 *
 * @param meta 附加信息
 * @returns 可序列化的键值对
 */
function metaEntries(meta: unknown): [string, unknown][] {
    if (meta === undefined || meta === null) {
        return []
    }
    if (meta instanceof Error) {
        return [
            ['error', meta.message],
            ['stack', meta.stack],
        ]
    }
    if (typeof meta === 'object') {
        return Object.entries(meta as Record<string, unknown>).filter(([key]) => key !== 'module')
    }
    return [['detail', meta]]
}

/**
 * 把结构化日志序列化成单行 JSON；循环引用与 BigInt 做安全降级，避免单条日志写失败。
 *
 * @param record 日志记录
 * @returns 单行 JSON 文本
 */
function stringifyRecord(record: Record<string, unknown>): string {
    try {
        const seen = new WeakSet<object>()
        return JSON.stringify(record, (_key, value: unknown) => {
            if (typeof value === 'bigint') {
                return value.toString()
            }
            if (value instanceof Error) {
                return { name: value.name, message: value.message, stack: value.stack }
            }
            if (typeof value === 'object' && value !== null) {
                if (seen.has(value)) {
                    return '[Circular]'
                }
                seen.add(value)
            }
            return value
        })
    } catch {
        // 极端情况下退回核心字段，保证文件行仍是合法 JSON。
        return JSON.stringify({
            level: record['level'],
            time: record['time'],
            module: record['module'],
            msg: record['msg'],
        })
    }
}

/**
 * 格式化一条日志。
 *
 * 控制台保留 `[HH:mm:ss 等级] [模块] 信息 附加字段` 的可读格式并按 TTY 着色；
 * 文件行是 pino 风格的 JSON：`{"level":30,"time":"...","module":"main","msg":"...", ...}`，
 * 不包含任何 ANSI 颜色转义，供日志查看器与导出直接解析。
 *
 * @param level 级别
 * @param message 消息
 * @param meta 附加信息
 * @param moduleName 显式模块名；缺省从消息 `[模块]` 前缀或默认 `main` 推断
 * @returns 控制台文本与 JSON 文件行
 */
function formatEntry(
    level: MainLogLevel,
    message: string,
    meta?: unknown,
    moduleName?: string,
): LogEntry {
    const now = new Date()
    const entries = metaEntries(meta)
    const metaModule =
        typeof meta === 'object' && meta !== null && !(meta instanceof Error)
            ? (meta as Record<string, unknown>)['module']
            : undefined
    const resolved = resolveLogModule(
        message,
        moduleName ?? (typeof metaModule === 'string' ? metaModule : undefined),
        'main',
    )
    const style = levelStyles[level]
    const label =
        process.stdout.isTTY === true ? style.color + style.label + ansiReset : style.label
    const extras = entries.map(([key, value]) => key + '=' + formatLogValue(value)).join(' ')
    const consoleLine = composeConsoleLine(
        formatConsoleClock(now),
        label,
        resolved.module,
        resolved.message,
        extras,
    )
    const fields: Record<string, unknown> = {}
    for (const [key, value] of entries) {
        fields[key] = value
    }
    const fileLine = stringifyRecord({
        ...fields,
        level: levelNumbers[level],
        time: Math.floor(now.getTime() / 1000),
        module: resolved.module,
        msg: resolved.message,
    })
    return { level, consoleLine, fileLine }
}

/**
 * 清理过期日志。
 *
 * @param directory 日志目录
 * @returns 无
 */
async function prune(directory: string): Promise<void> {
    try {
        const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000
        for (const name of await readdir(directory)) {
            if (!name.startsWith('desktop-') || !name.endsWith('.log')) {
                continue
            }
            const path = join(directory, name)
            try {
                if ((await stat(path)).mtimeMs < cutoff) {
                    await unlink(path)
                }
            } catch {
                // 单个文件占用不影响清理。
            }
        }
    } catch {
        // 目录不可读时保持静默。
    }
}

/**
 * 取得（并按需重建）当前日期的写入流。
 *
 * @returns 写入流；目录未配置或创建失败时返回 null
 */
function currentStream(): WriteStream | null {
    if (logDirectory === null) {
        return null
    }
    const now = new Date()
    const date = now.toISOString().slice(0, 10)
    if (stream !== null && streamDate === date) {
        return stream
    }
    stream?.end()
    try {
        stream = createWriteStream(join(logDirectory, 'desktop-' + date + '.log'), { flags: 'a' })
        // 流错误（磁盘只读/满）时放弃文件日志，控制台不受影响；下次写入再尝试重建。
        stream.on('error', () => {
            stream = null
            streamDate = ''
        })
        streamDate = date
        return stream
    } catch {
        stream = null
        streamDate = ''
        return null
    }
}

/**
 * 写出日志：控制台即时输出可读文本，文件写入单行 JSON（无颜色）。
 *
 * @param entry 已格式化的日志
 * @returns 无
 */
function write(entry: LogEntry): void {
    process.stdout.write(entry.consoleLine + '\n')
    if (logDirectory === null) {
        if (pending.length < maxPending) {
            pending.push(entry)
        }
        return
    }
    const target = currentStream()
    if (target === null || !target.writable) {
        return
    }
    target.write(entry.fileLine + '\n')
    // 错误级立即冲刷写入流，既保证崩溃前诊断尽快落盘，又不阻塞主进程同步写盘。
    if (entry.level === 'error') {
        target.uncork?.()
    }
}

/**
 * 尽力刷新缓冲流（周期与退出兜底）。错误级已改为同步追加落盘（SEC-15），这里只做常规刷新。
 *
 * @returns 无
 */
function flush(): void {
    if (stream !== null && stream.writable) {
        stream.uncork?.()
    }
}

/**
 * 配置日志目录并补写缓存。
 *
 * @param directory 数据目录下的 logs 目录
 * @returns 无
 */
export function configureMainLogger(directory: string): void {
    if (logDirectory !== null) {
        return
    }
    mkdirSync(directory, { recursive: true })
    logDirectory = directory
    // 过期日志清理延后到启动后空闲期，不占用首帧关键路径。
    const pruneTimer = setTimeout(() => {
        void prune(directory)
    }, 1_500)
    pruneTimer.unref()
    // 定时落盘 + 进程退出前兜底 flush，兼顾吞吐与不丢日志。
    if (flushTimer === null) {
        flushTimer = setInterval(flush, flushIntervalMs)
        // 定时器不应阻止进程退出。
        flushTimer.unref()
        process.once('beforeExit', () => {
            flush()
        })
    }
    for (const entry of pending.splice(0)) {
        write(entry)
    }
}

/** 主进程日志接口。 */
export interface MainLogger {
    /** 调试 */
    debug(message: string, meta?: unknown, moduleName?: string): void
    /** 普通 */
    info(message: string, meta?: unknown, moduleName?: string): void
    /** 警告 */
    warn(message: string, meta?: unknown, moduleName?: string): void
    /** 错误 */
    error(message: string, meta?: unknown, moduleName?: string): void
}

/**
 * 创建主进程日志。
 *
 * @returns 日志实现
 */
function createMainLogger(): MainLogger {
    const emit = (
        level: MainLogLevel,
        message: string,
        meta?: unknown,
        moduleName?: string,
    ): void => {
        // 默认级别 info：debug 不格式化、不写控制台；排查时用 PX_LOG_LEVEL=debug 显式打开。
        if (
            level === 'debug' &&
            process.env['PX_LOG_LEVEL'] !== 'debug' &&
            process.env['PX_DEBUG_LOG'] !== '1'
        ) {
            return
        }
        write(formatEntry(level, message, meta, moduleName))
    }
    return {
        debug: (message, meta, moduleName) => {
            emit('debug', message, meta, moduleName)
        },
        info: (message, meta, moduleName) => {
            emit('info', message, meta, moduleName)
        },
        warn: (message, meta, moduleName) => {
            emit('warn', message, meta, moduleName)
        },
        error: (message, meta, moduleName) => {
            emit('error', message, meta, moduleName)
        },
    }
}

/** 主进程共享日志实例。 */
export const mainLogger: MainLogger = createMainLogger()
