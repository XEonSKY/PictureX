/** 日志保留天数；启动时与跨天时按该天数清理历史文件。 */
export const LOG_RETENTION_DAYS = 30

/** 单个日志文件的大小上限，超出后按时间戳轮转。 */
export const LOG_MAX_BYTES = 10 * 1024 * 1024

/**
 * 本应用日志文件名正则：`desktop-`（主进程/内核实际写入）与旧 `engine-` 前缀，
 * 支持 `YYYY-MM-DD.log`、`YYYY-MM-DD.HHmmss.log` 及其 `.gz` 形式。
 *
 * 其它命名（包括旧实现留下的 `engine.log`）一律不匹配，清理时不会被删除。
 */
const logFileNamePattern =
    /^(desktop|engine)-(\d{4})-(\d{2})-(\d{2})(?:\.(\d{2})(\d{2})(\d{2}))?\.log(?:\.gz)?$/

/**
 * 按本地时区把日期格式化为 `YYYY-MM-DD`。
 *
 * @param date 日期
 * @returns 本地日期字符串
 */
export function formatLogDate(date: Date): string {
    const year = date.getFullYear()
    const month = String(date.getMonth() + 1).padStart(2, '0')
    const day = String(date.getDate()).padStart(2, '0')
    return `${String(year)}-${month}-${day}`
}

/**
 * 按本地时区把时间格式化为 `HHmmss`，用于体积轮转文件名。
 *
 * @param date 日期
 * @returns 本地时分秒字符串
 */
export function formatLogClock(date: Date): string {
    const hours = String(date.getHours()).padStart(2, '0')
    const minutes = String(date.getMinutes()).padStart(2, '0')
    const seconds = String(date.getSeconds()).padStart(2, '0')
    return `${hours}${minutes}${seconds}`
}

/**
 * 生成某一天的日志文件名。
 *
 * @param date 日期
 * @returns `engine-YYYY-MM-DD.log`
 */
export function dailyLogFileName(date: Date): string {
    return `engine-${formatLogDate(date)}.log`
}

/**
 * 生成体积轮转后的日志文件名。
 *
 * @param date 轮转时刻
 * @returns `engine-YYYY-MM-DD.HHmmss.log`
 */
export function rotatedLogFileName(date: Date): string {
    return `engine-${formatLogDate(date)}.${formatLogClock(date)}.log`
}

/**
 * 判断文件名是否本应用生成的日志（含 gzip 后的历史文件）。
 *
 * @param name 文件名，不含目录
 * @returns 本应用命名返回 true
 */
export function isEngineLogFileName(name: string): boolean {
    return logFileNamePattern.test(name)
}

/**
 * 从日志文件名中提取日期。
 *
 * 只接受本应用命名；旧实现的 `engine.log`、其它扩展名或非法日期的文件名返回 null。
 *
 * @param name 文件名，不含目录
 * @returns `YYYY-MM-DD`；无法识别返回 null
 */
export function parseLogDate(name: string): string | null {
    const match = logFileNamePattern.exec(name)
    if (!match) {
        return null
    }
    const year = match[2] ?? ''
    const month = match[3] ?? ''
    const day = match[4] ?? ''
    const yearValue = Number(year)
    const monthValue = Number(month)
    const dayValue = Number(day)
    const probe = new Date(yearValue, monthValue - 1, dayValue)
    if (
        probe.getFullYear() !== yearValue ||
        probe.getMonth() !== monthValue - 1 ||
        probe.getDate() !== dayValue
    ) {
        return null
    }
    return `${year}-${month}-${day}`
}

/**
 * 筛选需要清理的日志文件名。
 *
 * 以 `now` 所在本地日期往前推 `retentionDays` 天为界：早于该日期的文件过期，
 * 恰好等于边界日期的文件保留。只处理本应用命名的文件，其它文件名直接忽略。
 *
 * @param names 目录内的文件名列表
 * @param now 当前时间
 * @param retentionDays 保留天数，默认 30
 * @returns 过期文件名列表
 */
export function selectExpiredLogs(
    names: readonly string[],
    now: Date,
    retentionDays: number = LOG_RETENTION_DAYS,
): string[] {
    const cutoff = new Date(now.getFullYear(), now.getMonth(), now.getDate() - retentionDays)
    const cutoffKey = formatLogDate(cutoff)
    return names.filter((name) => {
        const date = parseLogDate(name)
        return date !== null && date < cutoffKey
    })
}
