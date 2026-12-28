/**
 * I/O 失败分类：区分可移动盘/网络盘离线、超时、缺失、忙与权限错误，
 * 供读路径快速失败、自动监听退避与重连恢复共用。
 */
import { readErrorCode } from '../util/error-code'

/** I/O 失败分类。 */
export type IoFailureKind = 'offline' | 'timeout' | 'missing' | 'busy' | 'permission' | 'unknown'

/** 设备被移除/盘符消失/网络不可达等离线类错误码。 */
const offlineCodes = new Set([
    'ENODEV',
    'ENXIO',
    'ESHUTDOWN',
    'EHOSTDOWN',
    'EHOSTUNREACH',
    'ENETUNREACH',
    'ENETDOWN',
    'ENETRESET',
    'ECONNRESET',
    'ECONNABORTED',
    'ENOTCONN',
    'ENOLINK',
    'EREMOTEIO',
])

/** 超时类错误码：网络盘/睡眠唤醒后的慢响应，需要退避而不是立刻重试。 */
const timeoutCodes = new Set([
    'ETIMEDOUT',
    'ESOCKETTIMEDOUT',
    'UND_ERR_CONNECT_TIMEOUT',
    'UND_ERR_HEADERS_TIMEOUT',
    'UND_ERR_BODY_TIMEOUT',
])

const missingCodes = new Set(['ENOENT', 'ENOTDIR'])
const busyCodes = new Set(['EBUSY', 'EAGAIN', 'EMFILE', 'ENFILE'])
const permissionCodes = new Set(['EACCES', 'EPERM'])

/**
 * 归类一次 I/O 失败。
 *
 * @param error 捕获到的异常
 * @returns 失败分类；无系统错误码时为 unknown
 */
export function classifyIoFailure(error: unknown): IoFailureKind {
    const code = readErrorCode(error)?.toUpperCase()
    if (code === undefined) {
        return 'unknown'
    }
    if (offlineCodes.has(code)) {
        return 'offline'
    }
    if (timeoutCodes.has(code)) {
        return 'timeout'
    }
    if (missingCodes.has(code)) {
        return 'missing'
    }
    if (busyCodes.has(code)) {
        return 'busy'
    }
    if (permissionCodes.has(code)) {
        return 'permission'
    }
    return 'unknown'
}

/**
 * 判断失败是否表示设备当前不可用（离线或超时）。
 *
 * @param error 捕获到的异常
 * @returns 设备不可用时为 true
 */
export function isDeviceUnavailableFailure(error: unknown): boolean {
    const kind = classifyIoFailure(error)
    return kind === 'offline' || kind === 'timeout'
}

/**
 * 判断失败是否适合立刻重试；离线/超时/权限错误应快速失败并退避，避免雪崩。
 *
 * @param error 捕获到的异常
 * @returns 可立即重试时为 true
 */
export function isImmediateRetryableFailure(error: unknown): boolean {
    const kind = classifyIoFailure(error)
    return kind === 'missing' || kind === 'busy' || kind === 'unknown'
}

/** 离线退避的默认首次延迟（毫秒）。 */
export const defaultOfflineRetryBaseMs = 15_000
/** 离线退避的默认上限（毫秒）。 */
export const defaultOfflineRetryMaxMs = 5 * 60_000

/**
 * 给一次 I/O 操作加超时；超时错误码为 ETIMEDOUT，交给上层按设备不可用处理。
 *
 * @param task 进行中的 I/O Promise
 * @param timeoutMs 超时毫秒；<=0 表示不限制
 * @param label 日志/错误标签
 * @returns 操作结果
 * @throws {Error} 超时后以 code=ETIMEDOUT 拒绝
 */
export async function withIoTimeout<T>(
    task: Promise<T>,
    timeoutMs: number,
    label = 'I/O',
): Promise<T> {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        return await task
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
        return await Promise.race([
            task,
            new Promise<never>((_resolve, reject) => {
                timer = setTimeout(() => {
                    reject(
                        Object.assign(new Error(`${label} 超时（${String(timeoutMs)}ms）`), {
                            code: 'ETIMEDOUT',
                        }),
                    )
                }, timeoutMs)
                timer.unref?.()
            }),
        ])
    } finally {
        if (timer !== undefined) {
            clearTimeout(timer)
        }
    }
}

/**
 * 计算离线类失败的退避延迟：从 baseMs 指数增长并封顶 maxMs。
 *
 * @param consecutiveFailures 连续失败次数（从 1 开始）
 * @param baseMs 首次退避毫秒
 * @param maxMs 退避上限毫秒
 * @returns 下次重试延迟毫秒
 */
export function offlineRetryDelayMs(
    consecutiveFailures: number,
    baseMs = defaultOfflineRetryBaseMs,
    maxMs = defaultOfflineRetryMaxMs,
): number {
    const failures = Math.max(1, Math.floor(consecutiveFailures))
    const exponent = Math.min(16, failures - 1)
    return Math.min(maxMs, Math.max(1, baseMs) * 2 ** exponent)
}
