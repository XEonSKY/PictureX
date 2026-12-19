/**
 * 运行时最小日志接口。
 *
 * `runtime` 只依赖契约，不能引用引擎日志实现；宿主通过 {@link setRuntimeLogger}
 * 注入，默认回退控制台，避免包内出现散落的 `console.*` 与中文日志。
 */

/** 运行时日志接口。 */
export interface RuntimeLogger {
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

/** 默认控制台实现。 */
const consoleLogger: RuntimeLogger = {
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
let sink: RuntimeLogger = consoleLogger

/**
 * 替换运行时日志实现。
 *
 * @param logger 宿主日志；省略时回退控制台
 * @returns 无
 */
export function setRuntimeLogger(logger?: RuntimeLogger): void {
    sink = logger ?? consoleLogger
}

/** 运行时日志。 */
export const runtimeLogger: RuntimeLogger = {
    warn: (message, meta) => {
        sink.warn(message, meta)
    },
    error: (message, meta) => {
        sink.error(message, meta)
    },
}
