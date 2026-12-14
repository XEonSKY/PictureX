import { appendFileSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { formatLogValue } from '@picturex/core/utils'

/**
 * 主进程与控制台统一的日志。
 *
 * 控制台输出单行可读格式并按级别着色（TTY 下），文件按天写入
 * `<数据目录>/logs/desktop-YYYY-MM-DD.log`，保留最近 14 天。
 * 数据目录未知时日志先缓存，配置后补写，保证启动早期输出不丢。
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

/** 日志目录；null 表示尚未配置。 */
let logDirectory: string | null = null
/** 配置前的缓存行。 */
const pending: string[] = []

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
 * 判断是否写文件日志。
 *
 * @returns 可写返回 true
 */
function fileEnabled(): boolean {
    return logDirectory !== null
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
 * 写出日志行。
 *
 * @param line 文本
 * @returns 无
 */
function write(line: string): void {
    process.stdout.write(line + '\n')
    if (!fileEnabled()) {
        if (pending.length < maxPending) {
            pending.push(line)
        }
        return
    }
    const directory = logDirectory as string
    const now = new Date()
    const name = 'desktop-' + now.toISOString().slice(0, 10) + '.log'
    try {
        appendFileSync(join(directory, name), line + '\n')
    } catch {
        // 磁盘只读或空间不足：控制台已有输出，不阻断主进程。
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
    for (const line of pending.splice(0)) {
        write(line)
    }
}

/**
 * 主进程日志接口。
 */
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
        write(formatLine(level, message, meta))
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
