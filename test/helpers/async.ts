/**
 * 测试用等待助手。
 *
 * 固定 sleep（`await new Promise((resolve) => setTimeout(resolve, N))`）把用例绑在
 * 「机器够快」的假设上：慢机器上偶发超时，快机器上白等 N 毫秒。条件等待把断言点
 * 前移到「状态真的变了」，既更快也更稳。确实需要让出事件循环时用 `nextMacrotask()`
 * （一轮宏任务），不要写死时长。
 */

/** 条件等待参数。 */
export interface WaitUntilOptions {
    /** 超时毫秒，默认 2000。 */
    readonly timeoutMs?: number
    /** 轮询间隔毫秒，默认 10。 */
    readonly intervalMs?: number
    /** 超时提示文案。 */
    readonly message?: string
}

/**
 * 轮询等待条件成立。
 *
 * @param predicate 条件函数，返回真值即视为成立；可以是异步函数
 * @param options 超时、轮询间隔与提示
 * @returns 无
 * @throws {Error} 超时仍未成立时抛出
 */
export async function waitUntil(
    predicate: () => boolean | Promise<boolean>,
    options: WaitUntilOptions = {},
): Promise<void> {
    const timeoutMs = options.timeoutMs ?? 2_000
    const intervalMs = options.intervalMs ?? 10
    const deadline = Date.now() + timeoutMs
    for (;;) {
        if (await predicate()) {
            return
        }
        if (Date.now() >= deadline) {
            throw new Error(options.message ?? `等待条件超时（${timeoutMs}ms）`)
        }
        await new Promise<void>((resolve) => setTimeout(resolve, intervalMs))
    }
}

/**
 * 轮询等待探测函数返回非空值。
 *
 * @param probe 探测函数，返回 null/undefined 表示尚未就绪
 * @param options 超时、轮询间隔与提示
 * @returns 探测到的值
 * @throws {Error} 超时仍未返回非空值时抛出
 */
/**
 * 公开接口。
 * @public
 */
export async function waitForValue<T>(
    probe: () => Promise<T | null | undefined> | T | null | undefined,
    options: WaitUntilOptions = {},
): Promise<T> {
    const timeoutMs = options.timeoutMs ?? 20_000
    const intervalMs = options.intervalMs ?? 20
    const deadline = Date.now() + timeoutMs
    for (;;) {
        const value = await probe()
        if (value !== null && value !== undefined) {
            return value
        }
        if (Date.now() >= deadline) {
            throw new Error(options.message ?? `等待超时（${timeoutMs}ms）`)
        }
        await new Promise<void>((resolve) => setTimeout(resolve, intervalMs))
    }
}

/**
 * 让出事件循环一轮（等价一次 `setTimeout 0`），用于等待 I/O 回调与定时器触发。
 *
 * @returns 无
 */
export async function nextMacrotask(): Promise<void> {
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
}
