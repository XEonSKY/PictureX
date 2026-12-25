/**
 * 控制台日志格式化辅助。
 *
 * 主进程日志与 pino 美化流共用同一套 `[HH:mm:ss 等级] [模块] 信息` 约定，
 * 模块优先取消息前缀 `[模块]`，其次取调用方显式传入值，最后回落默认模块。
 */

/** 格式化结果：模块与去掉前缀后的正文。 */
export interface LogModuleSplit {
    /** 模块名 */
    readonly module: string
    /** 去掉模块前缀后的消息 */
    readonly message: string
}

/**
 * 把日期格式化为本地 `HH:mm:ss`。
 *
 * @param date 日期
 * @returns 本地时分秒
 */
export function formatConsoleClock(date: Date): string {
    return [
        String(date.getHours()).padStart(2, '0'),
        String(date.getMinutes()).padStart(2, '0'),
        String(date.getSeconds()).padStart(2, '0'),
    ].join(':')
}

/**
 * 从消息中拆出模块前缀，并解析最终模块名。
 *
 * 消息形如 `[data] xxx` 时优先用 `data` 作为模块；否则使用显式模块；
 * 都没有时回落到调用方默认模块。
 *
 * @param message 原始消息
 * @param explicitModule 调用方显式指定的模块
 * @param fallback 默认模块
 * @returns 模块名与清洗后的消息
 */
export function resolveLogModule(
    message: string,
    explicitModule: string | undefined,
    fallback: string,
): LogModuleSplit {
    const match = /^\[([^\]\s]+)\]\s*(.*)$/s.exec(message)
    if (match?.[1] !== undefined) {
        return { module: match[1], message: match[2] ?? '' }
    }
    const explicit = explicitModule?.trim()
    if (explicit) {
        return { module: explicit, message }
    }
    return { module: fallback, message }
}

/**
 * 组装统一格式的控制台日志行：`[HH:mm:ss 等级] [模块] 信息 附加字段`。
 *
 * @param clock 已格式化的时分秒
 * @param levelLabel 等级标签
 * @param moduleName 模块名
 * @param message 正文
 * @param extras 附加字段文本（已格式化）
 * @returns 单行日志
 */
export function composeConsoleLine(
    clock: string,
    levelLabel: string,
    moduleName: string,
    message: string,
    extras: string,
): string {
    const detail = extras === '' ? '' : ' ' + extras
    return `[${clock} ${levelLabel}] [${moduleName}] ${message}${detail}`
}
