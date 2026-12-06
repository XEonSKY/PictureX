/** 混合逻辑时钟。 */
export interface Hlc {
    /** 物理时间，毫秒 */
    readonly wall: number
    /** 同一毫秒内的递增计数 */
    readonly counter: number
    /** 设备 ID，8 位十六进制 */
    readonly device: string
}

/** 紧凑序列化的 HLC 元组，用于日志行。 */
export type HlcTuple = [number, number, string]

/** 时钟接口。 */
export interface HlcClock {
    /**
     * 读取当前时钟，不推进。
     *
     * @returns 当前 HLC
     */
    current: () => Hlc
    /**
     * 生成本地事件的下一个 HLC。
     *
     * @returns 新的 HLC
     */
    tick: () => Hlc
    /**
     * 合并远端 HLC，返回合并后的当前时钟。
     *
     * @param remote 远端 HLC
     * @returns 合并后的 HLC
     */
    receive: (remote: Hlc) => Hlc
}

/**
 * 把 HLC 序列化为日志使用的元组。
 *
 * @param hlc 混合逻辑时钟
 * @returns 三元组
 */
export function encodeHlc(hlc: Hlc): HlcTuple {
    return [hlc.wall, hlc.counter, hlc.device]
}

/**
 * 从日志元组还原 HLC。
 *
 * @param tuple 三元组
 * @returns 混合逻辑时钟
 * @throws {TypeError} 元组结构或字段非法时抛出
 */
export function decodeHlc(tuple: unknown): Hlc {
    if (!Array.isArray(tuple) || tuple.length !== 3) {
        throw new TypeError('HLC 必须是三元组')
    }
    const [wall, counter, device] = tuple as unknown[]
    if (
        typeof wall !== 'number' ||
        !Number.isFinite(wall) ||
        typeof counter !== 'number' ||
        !Number.isInteger(counter) ||
        counter < 0 ||
        typeof device !== 'string' ||
        !/^[0-9a-f]{8}$/.test(device)
    ) {
        throw new TypeError('HLC 字段非法')
    }
    return { wall, counter, device }
}

/**
 * 按字典序比较两个 HLC。
 *
 * @param left 左值
 * @param right 右值
 * @returns 负数表示左小于右，0 表示相等，正数表示左大于右
 */
export function compareHlc(left: Hlc, right: Hlc): number {
    if (left.wall !== right.wall) {
        return left.wall - right.wall
    }
    if (left.counter !== right.counter) {
        return left.counter - right.counter
    }
    if (left.device === right.device) {
        return 0
    }
    return left.device < right.device ? -1 : 1
}

/**
 * 创建本地 HLC 时钟。
 *
 * @param deviceId 设备 ID，8 位十六进制
 * @param now 可注入的物理时钟，便于测试
 * @returns 时钟实例
 */
export function createHlcClock(deviceId: string, now: () => number = Date.now): HlcClock {
    let last: Hlc = { wall: -1, counter: 0, device: deviceId }

    const advance = (wall: number): Hlc => {
        if (wall === last.wall) {
            last = { wall, counter: last.counter + 1, device: deviceId }
        } else {
            last = { wall, counter: 0, device: deviceId }
        }
        return last
    }

    return {
        current: () => last,
        tick: () => advance(Math.max(now(), last.wall)),
        receive: (remote) => {
            const nextWall = Math.max(now(), last.wall, remote.wall)
            if (nextWall === last.wall && nextWall === remote.wall) {
                last = {
                    wall: nextWall,
                    counter: Math.max(last.counter, remote.counter) + 1,
                    device: deviceId,
                }
            } else if (nextWall === last.wall) {
                last = { wall: nextWall, counter: last.counter + 1, device: deviceId }
            } else if (nextWall === remote.wall) {
                last = { wall: nextWall, counter: remote.counter + 1, device: deviceId }
            } else {
                last = { wall: nextWall, counter: 0, device: deviceId }
            }
            return last
        },
    }
}
