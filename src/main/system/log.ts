import { textValue } from '../../renderer/contracts'
import {
    createReadStream,
    createWriteStream,
    existsSync,
    mkdirSync,
    readdirSync,
    renameSync,
    statSync,
    unlinkSync,
} from 'node:fs'
import { appendFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGzip } from 'node:zlib'
import pino from 'pino'
import { formatLogValue } from '../data/util'
import type { Level, StreamEntry } from 'pino'
import type { EngineLogger } from '../kernel' // 仅类型引用，避免运行时循环依赖
import {
    LOG_MAX_BYTES,
    dailyLogFileName,
    formatLogDate,
    rotatedLogFileName,
    selectExpiredLogs,
} from './log-rotation'
import { composeConsoleLine, formatConsoleClock, resolveLogModule } from './log-format'

/** 控制台默认级别。 */
const defaultConsoleLevel: Level = 'info'

/** 文件默认级别：默认只把 WARNING 及以上写进文件。 */
const defaultFileLevel: Level = 'warn'

/** 允许通过环境变量选择的级别。 */
const levelNames: readonly Level[] = ['trace', 'debug', 'info', 'warn', 'error', 'fatal']

/** 级别权重，用于取两条流中更详细的一条作为 pino 的记录生成级别。 */
const levelRanks: Record<Level, number> = {
    trace: 10,
    debug: 20,
    info: 30,
    warn: 40,
    error: 50,
    fatal: 60,
}

/**
 * 解析环境变量中的日志级别，缺失或非法时回退到默认值。
 *
 * @param value 环境变量值
 * @param fallback 默认级别
 * @returns 级别
 */
function resolveLevel(value: string | undefined, fallback: Level): Level {
    const normalized = value?.trim().toLowerCase()
    return levelNames.find((name) => name === normalized) ?? fallback
}

/**
 * 取两个级别中更详细的一个。
 *
 * pino 只会生成不低于自身 level 的记录，因此必须按两条流里更详细的一条生成，
 * 否则文件流上的 WARNING 会在控制台为 DEBUG 时被提前丢弃。
 *
 * @param left 级别
 * @param right 级别
 * @returns 更详细的级别
 */
function verboseLevel(left: Level, right: Level): Level {
    return levelRanks[left] <= levelRanks[right] ? left : right
}

/**
 * 把引擎日志的附加信息整理成 pino 的对象参数。
 *
 * pino 的对象必须放在消息之前，非对象值收进 `detail`；无法序列化的对象退化为字符串，
 * 避免单条日志因为循环引用或 BigInt 写入失败。
 *
 * @param meta 附加信息
 * @returns 直接传给 pino 的对象
 */
function toLogObject(meta: unknown): Record<string, unknown> {
    if (meta === undefined || meta === null) {
        return {}
    }
    if (meta instanceof Error) {
        return { error: meta.message, stack: meta.stack }
    }
    if (typeof meta !== 'object') {
        return { detail: meta }
    }
    try {
        JSON.stringify(meta)
        return meta as Record<string, unknown>
    } catch {
        return { detail: textValue(meta) }
    }
}

/** 级别数值到可读名称。 */
const levelLabels: Record<number, string> = {
    10: 'TRACE',
    20: 'DEBUG',
    30: 'INFO',
    40: 'WARN',
    50: 'ERROR',
    60: 'FATAL',
}

/** 级别对应的 ANSI 颜色，仅终端输出使用。 */
const levelColors: Record<number, string> = {
    10: '\u001b[90m',
    20: '\u001b[90m',
    30: '\u001b[36m',
    40: '\u001b[33m',
    50: '\u001b[31m',
    60: '\u001b[35m',
}

/** 重置 ANSI 颜色。 */
const ansiReset = '\u001b[0m'

/**
 * 控制台美化输出流。
 *
 * pino 往流里写的是 JSON 行；这里解析后重排成一行可读日志：
 * `[HH:mm:ss LEVEL] [模块] 消息 key=value ...`，TTY 下按级别着色。
 * 解析失败时原样输出，宁可难看也不丢日志。
 */
class PrettyConsoleStream extends Writable {
    /** 是否启用颜色。 */
    private readonly colored: boolean

    /**
     * 创建美化流。
     *
     * @param colored 是否输出 ANSI 颜色
     */
    constructor(colored: boolean) {
        super()
        this.colored = colored
    }

    /**
     * 写入一条 pino 记录。
     *
     * @param chunk JSON 行
     * @param _encoding 编码
     * @param callback 完成回调
     * @returns 无
     */
    override _write(
        chunk: Buffer | string,
        _encoding: BufferEncoding,
        callback: (error?: Error | null) => void,
    ): void {
        const raw = (typeof chunk === 'string' ? chunk : chunk.toString()).trim()
        if (raw === '') {
            callback()
            return
        }
        let line = raw
        try {
            const record = JSON.parse(raw) as Record<string, unknown>
            const level = typeof record['level'] === 'number' ? record['level'] : 30
            const time =
                typeof record['time'] === 'number'
                    ? new Date(record['time'])
                    : typeof record['time'] === 'string'
                      ? new Date(record['time'])
                      : new Date()
            const clock = formatConsoleClock(time)
            const label = levelLabels[level] ?? 'INFO'
            const prefix = this.colored ? levelColors[level] + label + ansiReset : label
            const extras = Object.entries(record)
                .filter(
                    ([key]) => !['level', 'time', 'pid', 'hostname', 'msg', 'module'].includes(key),
                )
                .map(([key, value]) => key + '=' + formatLogValue(value))
                .join(' ')
            const rawMessage = typeof record['msg'] === 'string' ? record['msg'] : ''
            const explicitModule =
                typeof record['module'] === 'string' ? record['module'] : undefined
            const resolved = resolveLogModule(rawMessage, explicitModule, 'kernel')
            line = composeConsoleLine(clock, prefix, resolved.module, resolved.message, extras)
        } catch {
            // 非 JSON（极少见）原样输出。
        }
        if (process.stdout.write(line + '\n')) {
            callback()
            return
        }
        process.stdout.once('drain', () => callback())
    }
}
/**
 * 按天与体积轮转的日志写入流。
 *
 * 写入采用同步追加，保证进程被直接退出时已产生的日志不会丢；轮转文件的 gzip 压缩与
 * 过期清理走异步，不阻塞写入。目录不可写或写入失败时静默放弃文件日志，控制台输出不受影响。
 */
class RotatingLogSink extends Writable {
    /** 日志目录 */
    private readonly directory: string
    /** 当前文件对应的本地日期 */
    private currentDate: string
    /** 当前文件绝对路径 */
    private currentPath: string
    /** 当前文件已写入字节数，用于判断体积轮转 */
    private bytes: number
    /** 是否已放弃文件日志 */
    private broken = false
    /** 压缩失败是否已提示过 */
    private gzipWarned = false
    /** 日志保留天数 */
    private readonly retentionDays: number

    /**
     * 创建写入流，并清理超过保留天数的历史文件。
     *
     * @param directory 日志目录
     * @param retentionDays 保留天数，默认 30
     */
    constructor(directory: string, retentionDays: number) {
        super()
        this.directory = directory
        this.retentionDays = retentionDays
        const now = new Date()
        this.currentDate = formatLogDate(now)
        this.currentPath = join(directory, dailyLogFileName(now))
        this.bytes = 0
        mkdirSync(directory, { recursive: true })
        this.bytes = existsSync(this.currentPath) ? statSync(this.currentPath).size : 0
        this.prune(now)
    }

    /**
     * 文件是否仍可写；创建阶段不可写时调用方退化为纯控制台输出。
     *
     * @returns 可写返回 true
     */
    get available(): boolean {
        return !this.broken
    }

    /**
     * 写入一段日志。
     *
     * @param chunk pino 生成的一行 JSON
     * @param _encoding 编码，pino 固定写 Buffer
     * @param callback 完成回调
     * @returns 无
     */
    override _write(
        chunk: Buffer | string,
        _encoding: BufferEncoding,
        callback: (error?: Error | null) => void,
    ): void {
        const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
        if (this.broken) {
            callback()
            return
        }
        try {
            const now = new Date()
            const date = formatLogDate(now)
            if (date !== this.currentDate) {
                // 跨天：旧文件保持原名压缩归档，新的一天从空文件开始。
                this.compress(this.currentPath, `${this.currentPath}.gz`)
                this.currentDate = date
                this.currentPath = join(this.directory, dailyLogFileName(now))
                this.bytes = 0
                this.prune(now)
            } else if (this.bytes + buffer.length > LOG_MAX_BYTES) {
                this.rollBySize(now)
            }
            // 异步追加：写入排队到 libuv 线程池，不阻塞主进程事件循环。
            appendFile(this.currentPath, buffer).then(
                () => {
                    this.bytes += buffer.length
                    callback()
                },
                () => {
                    this.broken = true
                    callback()
                },
            )
            return
        } catch {
            // 磁盘只读、空间耗尽或权限不足：放弃文件日志，控制台仍有完整输出。
            this.broken = true
        }
        callback()
    }

    /**
     * 单文件超过上限时改名为带时间戳的文件，并异步压缩。
     *
     * @param now 轮转时刻
     * @returns 无
     */
    private rollBySize(now: Date): void {
        const rotated = join(this.directory, rotatedLogFileName(now))
        try {
            renameSync(this.currentPath, rotated)
        } catch {
            // 改名失败时继续写当前文件，避免日志丢失。
            return
        }
        this.compress(rotated, `${rotated}.gz`)
        this.currentPath = join(this.directory, dailyLogFileName(now))
        this.bytes = 0
    }

    /**
     * 异步压缩已轮转的文件，成功后删除原文件；失败只提示一次，不影响主流程。
     *
     * @param source 待压缩文件
     * @param target 压缩结果
     * @returns 无
     */
    private compress(source: string, target: string): void {
        if (!existsSync(source)) {
            return
        }
        void (async () => {
            try {
                await pipeline(createReadStream(source), createGzip(), createWriteStream(target))
                unlinkSync(source)
            } catch (error) {
                if (!this.gzipWarned) {
                    this.gzipWarned = true
                    console.warn(
                        '[engine] 日志压缩失败，保留未压缩文件',
                        error instanceof Error ? error.message : error,
                    )
                }
            }
        })()
    }

    /**
     * 清理超过保留天数的日志文件，旧实现留下的 `engine.log` 不在处理范围内。
     *
     * @param now 当前时间
     * @returns 无
     */
    private prune(now: Date): void {
        let names: string[]
        try {
            names = readdirSync(this.directory)
        } catch {
            return
        }
        for (const name of selectExpiredLogs(names, now, this.retentionDays)) {
            try {
                unlinkSync(join(this.directory, name))
            } catch {
                // 单个文件被占用不影响其它文件清理。
            }
        }
    }
}

/**
 * 创建引擎日志实现。
 *
 * 控制台以单行可读格式输出（默认 INFO 及以上，`PX_CONSOLE_LOG_LEVEL` 可覆盖）；
 * 文件写入 `<dataDir>/logs/engine-YYYY-MM-DD.log`（默认 WARN 及以上，`PX_LOG_LEVEL` 可覆盖），
 * 按天分文件、单文件超过 10 MB 轮转，跨天与轮转后异步 gzip，保留最近 30 天。
 * 旧实现留下的单文件 `logs/engine.log` 属于用户数据，既不删除也不压缩。
 *
 * @param dataDir 数据目录
 * @param options 文件级别与保留天数；省略时读环境变量与默认值
 * @returns 日志实现
 */
export function createFileLogger(
    dataDir: string,
    options: { fileLevel?: Level; retentionDays?: number } = {},
): EngineLogger {
    const consoleLevel = resolveLevel(process.env['PX_CONSOLE_LOG_LEVEL'], defaultConsoleLevel)
    const fileLevel = resolveLevel(
        options.fileLevel ?? process.env['PX_LOG_LEVEL'],
        defaultFileLevel,
    )
    const retentionDays =
        typeof options.retentionDays === 'number' && options.retentionDays > 0
            ? Math.floor(options.retentionDays)
            : 30
    const streams: StreamEntry[] = [
        { level: consoleLevel, stream: new PrettyConsoleStream(process.stdout.isTTY === true) },
    ]
    try {
        const sink = new RotatingLogSink(join(dataDir, 'logs'), retentionDays)
        if (sink.available) {
            streams.push({ level: fileLevel, stream: sink })
        }
    } catch {
        // 目录不可写时退化为纯控制台输出，不影响引擎启动。
    }
    const logger = pino(
        {
            level: verboseLevel(consoleLevel, fileLevel),
            timestamp: pino.stdTimeFunctions.isoTime,
        },
        pino.multistream(streams),
    )
    return {
        debug: (message, meta) => {
            logger.debug({ module: 'kernel', ...toLogObject(meta) }, message)
        },
        info: (message, meta) => {
            logger.info({ module: 'kernel', ...toLogObject(meta) }, message)
        },
        warn: (message, meta) => {
            logger.warn({ module: 'kernel', ...toLogObject(meta) }, message)
        },
        error: (message, meta) => {
            logger.error({ module: 'kernel', ...toLogObject(meta) }, message)
        },
    }
}
