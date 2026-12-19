import {
    appendFileSync,
    createWriteStream,
    mkdirSync,
    readdirSync,
    statSync,
    unlinkSync,
} from 'node:fs'
import type { WriteStream } from 'node:fs'
import { join } from 'node:path'
import { formatLogValue } from '../engine/data/util'

/**
 * 主进程与控制台统一的日志。
 *
 * 控制台输出单行可读格式并按级别着色（TTY 下），文件按天写入
 * `<数据目录>/logs/desktop-YYYY-MM-DD.log`，保留最近 14 天。
 * 数据目录未知时日志先缓存，配置后补写，保证启动早期输出不丢。
 *
 * 文件写入走 `createWriteStream` 缓冲、非阻塞主进程事件循环；为兼顾崩溃诊断，
 * 错误级立即落盘、正常级定时 flush、进程退出前再 flush 一次。
 */

/** 日志级别。 */
type MainLogLevel = 'debug' | 'info' | 'warn' | 'error'

/** 级别标签与颜色。 */
const levelStyles: Record<MainLogLevel, { label: string; color: string }> = {
    debug: { label: 'DEBUG', color: '\u001b[90m' },
    info: { label: 'INFO ', color: '\u001b[36m' },
    warn: { label: 'WARN ', color: '\u001b[33m' },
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
/** 配置前的缓存行。 */
const pending: string[] = []
/** 当前写入流；跨天或失败时重建。 */
let stream: WriteStream | null = null
/** 当前写入流对应的本地日期，跨天时换文件。 */
let streamDate = ''
/** 定时落盘句柄。 */
let flushTimer: ReturnType<typeof setInterval> | null = null

/**
 * 把一条记录写成单行文本。
 *
 * @param level 级别
 * @param message 消息
 * @param meta 附加信息
 * @returns 控制台文本
 */
function formatLine(level: MainLogLevel, message: string, meta?: unknown): string {
    const now = new Date()
    const clock = [now.getHours(), now.getMinutes(), now.getSeconds()]
        .map((part) => String(part).padStart(2, '0'))
        .join(':')
    const style = levelStyles[level]
    const label =
        process.stdout.isTTY === true ? style.color + style.label + ansiReset : style.label
    const extras =
        meta === undefined || meta === null
            ? ''
            : ' ' +
              (typeof meta === 'object'
                  ? Object.entries(meta as Record<string, unknown>)
                        .map(([key, value]) => key + '=' + formatLogValue(value))
                        .join(' ')
                  : formatLogValue(meta))
    return clock + ' ' + label + ' ' + message + extras
}

/**
 * 清理过期日志。
 *
 * @param directory 日志目录
 * @returns 无
 */
function prune(directory: string): void {
    try {
        const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000
        for (const name of readdirSync(directory)) {
            if (!name.startsWith('desktop-') || !name.endsWith('.log')) {
                continue
            }
            const path = join(directory, name)
            try {
                if (statSync(path).mtimeMs < cutoff) {
                    unlinkSync(path)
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
 * 当前日期对应的日志文件路径。
 *
 * @returns 日志文件路径；未配置目录时返回 null
 */
function currentLogPath(): string | null {
    if (logDirectory === null) {
        return null
    }
    const date = new Date().toISOString().slice(0, 10)
    return join(logDirectory, 'desktop-' + date + '.log')
}

/**
 * 写出日志行：控制台即时，文件走缓冲流。
 *
 * @param level 级别
 * @param line 文本
 * @returns 无
 */
function write(level: MainLogLevel, line: string): void {
    process.stdout.write(line + '\n')
    if (logDirectory === null) {
        if (pending.length < maxPending) {
            pending.push(line)
        }
        return
    }
    // 错误级同步追加落盘，保证崩溃前最后一条诊断不被缓冲吞掉（SEC-15）。
    if (level === 'error') {
        const errorPath = currentLogPath()
        if (errorPath !== null) {
            try {
                appendFileSync(errorPath, line + '\n')
                return
            } catch {
                // 同步写失败则回退到常规流写入。
            }
        }
    }
    const target = currentStream()
    if (target === null || !target.writable) {
        return
    }
    target.write(line + '\n')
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
    prune(directory)
    // 定时落盘 + 进程退出前兜底 flush，兼顾吞吐与不丢日志。
    if (flushTimer === null) {
        flushTimer = setInterval(flush, flushIntervalMs)
        // 定时器不应阻止进程退出。
        flushTimer.unref()
        process.once('beforeExit', () => {
            flush()
        })
    }
    for (const line of pending.splice(0)) {
        write('info', line)
    }
}

/** 主进程日志接口。 */
export interface MainLogger {
    /** 调试 */
    debug(message: string, meta?: unknown): void
    /** 普通 */
    info(message: string, meta?: unknown): void
    /** 警告 */
    warn(message: string, meta?: unknown): void
    /** 错误 */
    error(message: string, meta?: unknown): void
}

/**
 * 创建主进程日志。
 *
 * @returns 日志实现
 */
function createMainLogger(): MainLogger {
    const emit = (level: MainLogLevel, message: string, meta?: unknown): void => {
        write(level, formatLine(level, message, meta))
    }
    return {
        debug: (message, meta) => {
            emit('debug', message, meta)
        },
        info: (message, meta) => {
            emit('info', message, meta)
        },
        warn: (message, meta) => {
            emit('warn', message, meta)
        },
        error: (message, meta) => {
            emit('error', message, meta)
        },
    }
}

/** 主进程共享日志实例。 */
export const mainLogger: MainLogger = createMainLogger()
