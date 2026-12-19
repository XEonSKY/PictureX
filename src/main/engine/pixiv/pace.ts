/** 同步节奏档位：与设置项 `pixiv.syncPace` 取值一致。 */
export type PixivSyncPace = 'gentle' | 'balanced' | 'fast'

/** 一档节奏的请求参数。 */
export interface PixivPaceProfile {
    /** 基础请求间隔毫秒 */
    readonly minIntervalMs: number
    /** 随机抖动上限毫秒：实际间隔 = 基础间隔 + [0, 抖动) */
    readonly jitterMs: number
    /** 同期并发的详情预取通道数 */
    readonly lanes: number
}

/**
 * 三档节奏参数。
 *
 * 温和档最不容易触发限流，适合网络不稳或账号被重点照顾时；均衡档是默认值，
 * 大约每秒 1 个请求；快速档只在网络稳定时选，撞墙后仍会自适应退避。
 */
const PACE_PROFILES: Readonly<Record<PixivSyncPace, PixivPaceProfile>> = {
    gentle: { minIntervalMs: 1_800, jitterMs: 800, lanes: 1 },
    balanced: { minIntervalMs: 1_000, jitterMs: 600, lanes: 2 },
    fast: { minIntervalMs: 500, jitterMs: 400, lanes: 3 },
}

/**
 * 读取节奏档位参数。
 *
 * @param pace 档位；未知值按均衡档处理
 * @returns 该档位的请求参数
 */
export function pixivPaceProfile(pace: string | null | undefined): PixivPaceProfile {
    if (pace === 'gentle' || pace === 'fast') {
        return PACE_PROFILES[pace]
    }
    return PACE_PROFILES.balanced
}
