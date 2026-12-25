/**
 * 核心层最小日志接口。
 *
 * core 不能依赖引擎或桌面主进程的日志实现，但也不能直接写 `console.*`：
 * 这里提供可注入的日志槽，默认落到控制台（英文前缀），由宿主启动时替换。
 */

/** 核心日志接口。 */
export interface CoreLogger {
    /**
     * 记录警告。
     *
     * @param message 英文日志文案
     * @param meta 结构化上下文
     * @returns 无
     */
    warn(message: string, meta?: unknown): void
    /**
     * 记录错误。
     *
     * @param message 英文日志文案
     * @param meta 结构化上下文
     * @returns 无
     */
    error(message: string, meta?: unknown): void
}

/** 默认日志：宿主未注入时只写控制台，便于单测与独立运行。 */
const consoleLogger: CoreLogger = {
    warn: (message, meta) => {
        if (meta === undefined) {
            console.warn(`[picturex] ${message}`)
        } else {
            console.warn(`[picturex] ${message}`, meta)
        }
    },
    error: (message, meta) => {
        if (meta === undefined) {
            console.error(`[picturex] ${message}`)
        } else {
            console.error(`[picturex] ${message}`, meta)
        }
    },
}

/** 当前日志实现。 */
let sink: CoreLogger = consoleLogger

/**
 * 替换核心日志实现。
 *
 * @param logger 宿主日志；省略时回退控制台
 * @returns 无
 */
export function setCoreLogger(logger?: CoreLogger): void {
    sink = logger ?? consoleLogger
}

/** 核心层日志。 */
export const coreLogger: CoreLogger = {
    warn: (message, meta) => {
        sink.warn(message, meta)
    },
    error: (message, meta) => {
        sink.error(message, meta)
    },
}
