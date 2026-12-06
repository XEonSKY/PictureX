/**
 * Pixiv 在线连续失败计数。
 *
 * 在线来源的列表连续失败三次就回落到本地数据，避免用户停留在一个只会失败的列表上。
 * 计数规则只有两条：失败累加、成功清零；同一轮连续失败最多触发一次回落，
 * 触发后要等下一次成功或显式重置才会重新计数。
 */

/** 触发回落的连续失败次数。 */
const PIXIV_ONLINE_FAILURE_LIMIT = 3

/** 在线健康状态。 */
export interface PixivOnlineHealth {
    /** 当前连续失败次数 */
    failures: number
    /** 本轮连续失败是否已经触发过回落 */
    fired: boolean
}

/** 一次列表请求的结果。 */
export type PixivOnlineOutcome = 'failure' | 'success'

/** 一次状态推进的结果。 */
export interface PixivOnlineAdvance {
    /** 推进后的状态 */
    state: PixivOnlineHealth
    /** 本次是否触发回落；同一轮连续失败只触发一次 */
    trigger: boolean
}

/**
 * 创建初始健康状态。
 *
 * @returns 失败次数为 0、尚未触发过回落的状态
 */
export function createPixivOnlineHealth(): PixivOnlineHealth {
    return { failures: 0, fired: false }
}

/**
 * 按一次请求结果推进状态（纯函数，便于单测）。
 *
 * 成功即清零；失败累加，达到阈值且本轮未触发过时给出触发标记。
 *
 * @param state 当前状态
 * @param outcome 本次请求结果
 * @param limit 触发阈值，默认 PIXIV_ONLINE_FAILURE_LIMIT
 * @returns 推进后的状态与本次是否触发回落
 */
export function advancePixivOnlineHealth(
    state: PixivOnlineHealth,
    outcome: PixivOnlineOutcome,
    limit: number = PIXIV_ONLINE_FAILURE_LIMIT,
): PixivOnlineAdvance {
    if (outcome === 'success') {
        return { state: createPixivOnlineHealth(), trigger: false }
    }
    const failures = state.failures + 1
    const trigger = !state.fired && failures >= limit
    return {
        state: { failures, fired: state.fired || trigger },
        trigger,
    }
}

/** 模块级计数状态：一个宿主页面共享一份。 */
let health = createPixivOnlineHealth()

/** 触发回落时执行的回调。 */
let fallbackHandler: (() => void) | null = null

/**
 * 注册回落回调；同一时间只保留一个处理器。
 *
 * @param handler 达到阈值时执行的回调
 * @returns 注销函数
 */
export function registerPixivFallbackHandler(handler: () => void): () => void {
    fallbackHandler = handler
    return () => {
        if (fallbackHandler === handler) {
            fallbackHandler = null
        }
    }
}

/**
 * 记录一次在线请求失败。
 *
 * @param limit 触发阈值，默认 PIXIV_ONLINE_FAILURE_LIMIT
 * @returns 本次是否触发回落
 */
export function reportPixivOnlineFailure(limit?: number): boolean {
    const result = advancePixivOnlineHealth(health, 'failure', limit)
    health = result.state
    if (result.trigger) {
        fallbackHandler?.()
    }
    return result.trigger
}

/**
 * 记录一次在线请求成功：连续失败清零。
 *
 * @returns 无
 */
export function reportPixivOnlineSuccess(): void {
    health = advancePixivOnlineHealth(health, 'success').state
}

/**
 * 重置连续失败计数与已触发标记。
 *
 * 只清状态，不注销回调：切换数据来源或被宿主显式清理时调用。
 *
 * @returns 无
 */
export function resetPixivOnlineHealth(): void {
    health = createPixivOnlineHealth()
}

/**
 * 读取当前状态快照。
 *
 * @returns 状态副本，修改它不会影响内部计数
 */
export function getPixivOnlineHealth(): PixivOnlineHealth {
    return { ...health }
}
