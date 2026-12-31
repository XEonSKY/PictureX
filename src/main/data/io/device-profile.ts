import { mkdir, open, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/** 存储介质类型：决定并发、预读与批写策略。 */
export type DeviceKind = 'ssd' | 'hdd' | 'usb' | 'network'

/** 单一介质的 I/O 配置。 */
export interface DeviceProfile {
    /** 介质类型 */
    readonly kind: DeviceKind
    /** 分析/缩略图生成并发 */
    readonly analysisConcurrency: number
    /** 导入复制并发 */
    readonly importConcurrency: number
    /** pack 并发读上限 */
    readonly readConcurrency: number
    /** 预读窗口字节数（0 表示不主动预读） */
    readonly readAheadBytes: number
    /** 每批写入行数 */
    readonly writeBatchRows: number
    /** 是否允许 SQLite mmap */
    readonly mmapEnabled: boolean
}

/** 各介质的保守配置；用户可用 PX_DEVICE_PROFILE 覆盖。 */
const profiles: Record<DeviceKind, DeviceProfile> = {
    ssd: {
        kind: 'ssd',
        analysisConcurrency: 2,
        importConcurrency: 4,
        readConcurrency: 4,
        readAheadBytes: 256 * 1024,
        writeBatchRows: 500,
        mmapEnabled: true,
    },
    hdd: {
        kind: 'hdd',
        analysisConcurrency: 1,
        importConcurrency: 1,
        readConcurrency: 1,
        readAheadBytes: 512 * 1024,
        writeBatchRows: 200,
        mmapEnabled: false,
    },
    usb: {
        kind: 'usb',
        analysisConcurrency: 1,
        importConcurrency: 1,
        readConcurrency: 1,
        readAheadBytes: 128 * 1024,
        writeBatchRows: 100,
        mmapEnabled: false,
    },
    network: {
        kind: 'network',
        analysisConcurrency: 1,
        importConcurrency: 1,
        readConcurrency: 1,
        readAheadBytes: 0,
        writeBatchRows: 50,
        mmapEnabled: false,
    },
}

/**
 * 判断字符串是否为合法介质类型。
 *
 * @param value 待判断值
 * @returns 合法时为 true
 */
export function isDeviceKind(value: string): value is DeviceKind {
    return value === 'ssd' || value === 'hdd' || value === 'usb' || value === 'network'
}

/**
 * 按观测到的 I/O 延迟推断介质；探测失败/未知时回到 SSD 保守默认。
 *
 * @param latencyMs 单次随机读延迟毫秒
 * @returns 介质类型
 */
export function classifyDeviceLatency(latencyMs: number): DeviceKind {
    if (!Number.isFinite(latencyMs) || latencyMs <= 0) {
        return 'ssd'
    }
    if (latencyMs <= 5) {
        return 'ssd'
    }
    if (latencyMs <= 30) {
        return 'hdd'
    }
    return 'network'
}

/**
 * 解析设备配置：显式覆盖优先，其次延迟推断，最后默认 SSD。
 *
 * @param override 显式介质覆盖（如 `hdd`）
 * @param observedLatencyMs 观测到的随机读延迟
 * @returns 介质配置
 */
export function resolveDeviceProfile(override?: string, observedLatencyMs?: number): DeviceProfile {
    const normalized = override?.trim().toLowerCase()
    if (normalized !== undefined && isDeviceKind(normalized)) {
        return profiles[normalized]
    }
    if (observedLatencyMs !== undefined) {
        return profiles[classifyDeviceLatency(observedLatencyMs)]
    }
    return profiles.ssd
}

/**
 * 从环境变量读取用户覆盖的介质配置。
 *
 * @param env 环境变量表
 * @param observedLatencyMs 可选延迟观测
 * @returns 介质配置
 */
export function profileFromEnvironment(
    env: NodeJS.ProcessEnv = process.env,
    observedLatencyMs?: number,
): DeviceProfile {
    return resolveDeviceProfile(env['PX_DEVICE_PROFILE'], observedLatencyMs)
}

/** 运行期按延迟观测自适应降级的介质配置。 */
export class AdaptiveDeviceProfile {
    private profile: DeviceProfile
    private samples = 0

    /**
     * 创建自适应配置。
     *
     * @param override 初始显式覆盖
     * @param initialProfile 已探测出的初始配置（优先于延迟推断）
     */
    constructor(override?: string, initialProfile?: DeviceProfile) {
        this.profile = initialProfile ?? resolveDeviceProfile(override)
    }

    /**
     * 读取当前配置。
     *
     * @returns 当前介质配置
     */
    get(): DeviceProfile {
        return this.profile
    }

    /**
     * 观察一次随机读延迟；连续高延迟样本触发降级，且不会在运行期自动升档。
     *
     * @param latencyMs 延迟毫秒
     * @returns 更新后的配置
     */
    observeLatency(latencyMs: number): DeviceProfile {
        this.samples += 1
        if (this.samples < 5) {
            return this.profile
        }
        const suggested = classifyDeviceLatency(latencyMs)
        const order: DeviceKind[] = ['ssd', 'hdd', 'usb', 'network']
        if (order.indexOf(suggested) > order.indexOf(this.profile.kind)) {
            this.profile = profiles[suggested]
        }
        return this.profile
    }
}

/** 初始化配置探测的单次小样本算法：写临时文件并测量多次随机读平均耗时。 */
const probeFileBytes = 1024 * 1024
const probeReadBytes = 32 * 1024
const probeReads = 8

/**
 * 在数据目录采样小文件随机读延迟；仅用于启动时一次性介质判断，不保留临时文件。
 *
 * @param directory 可写数据目录
 * @returns 平均随机读延迟（毫秒）
 */
export async function probeDeviceLatency(directory: string): Promise<number> {
    await mkdir(directory, { recursive: true })
    const path = join(directory, `.px-device-probe-${process.pid}-${Date.now().toString(36)}`)
    const block = Buffer.alloc(probeFileBytes, 0x5a)
    const scratch = Buffer.allocUnsafe(probeReadBytes)
    const started = performance.now()
    let handle: Awaited<ReturnType<typeof open>> | null = null
    try {
        await writeFile(path, block)
        handle = await open(path, 'r')
        let elapsed = 0
        for (let index = 0; index < probeReads; index += 1) {
            const offset =
                ((index * 2654435761) % (probeFileBytes / probeReadBytes)) * probeReadBytes
            const before = performance.now()
            const { bytesRead } = await handle.read(scratch, 0, probeReadBytes, offset)
            elapsed += performance.now() - before
            if (bytesRead !== probeReadBytes) {
                throw new RangeError('设备探测样本读取不完整')
            }
        }
        return elapsed / probeReads
    } catch {
        // 无法写入/读取样本时按已耗时保守估计，但避免把极短失败误判为网络盘。
        return Math.min(30, (performance.now() - started) / probeReads)
    } finally {
        try {
            await handle?.close()
        } catch {
            // 句柄已因设备错误关闭时忽略。
        }
        try {
            await rm(path, { force: true })
        } catch {
            // 临时探测文件删除失败留给启动孤儿临时文件清理。
        }
    }
}

/** 全局活动配置：由启动探测/环境覆盖安装，读路径每次读取最新值。 */
let activeAdaptive = new AdaptiveDeviceProfile(process.env['PX_DEVICE_PROFILE'])
let observedReads = 0

/**
 * 读取当前活动介质配置。
 *
 * @returns 当前介质配置
 */
export function getActiveDeviceProfile(): DeviceProfile {
    return activeAdaptive.get()
}

/**
 * 直接安装活动介质配置，供测试或设置覆盖。
 *
 * @param profile 介质配置
 * @returns 无
 */
export function setActiveDeviceProfile(profile: DeviceProfile): void {
    activeAdaptive = new AdaptiveDeviceProfile(profile.kind, profile)
}

/**
 * 注入观测延迟以触发运行期自适应降级；每 32 次读只采一个样本，避免度量成本回到热路径。
 *
 * @param latencyMs 本次读耗时毫秒
 * @returns 更新后的配置
 */
export function observeActiveDeviceReadLatency(latencyMs: number): DeviceProfile {
    observedReads += 1
    if (observedReads % 32 !== 0) {
        return activeAdaptive.get()
    }
    return activeAdaptive.observeLatency(latencyMs)
}

/**
 * 恢复默认活动配置，供测试隔离使用。
 *
 * @param override 可选显式覆盖
 * @returns 无
 */
export function resetActiveDeviceProfileForTests(override?: string): void {
    activeAdaptive = new AdaptiveDeviceProfile(override)
    observedReads = 0
}

/** 活动配置初始化参数。 */
export interface InitializeDeviceProfileOptions {
    /** 可写数据目录 */
    readonly dataDir: string
    /** 环境变量表；默认 process.env */
    readonly env?: NodeJS.ProcessEnv
    /** 可注入延迟采样器，测试用 */
    readonly sampler?: (directory: string) => Promise<number>
}

/**
 * 启动或首次读取前初始化活动介质配置：显式覆盖优先，否则采样小文件随机读延迟。
 *
 * @param options 数据目录、环境表与可注入采样器
 * @returns 初始化后的配置
 */
export async function initializeActiveDeviceProfile(
    options: InitializeDeviceProfileOptions,
): Promise<DeviceProfile> {
    const env = options.env ?? process.env
    const override = env['PX_DEVICE_PROFILE']
    if (override !== undefined && isDeviceKind(override.trim().toLowerCase())) {
        activeAdaptive = new AdaptiveDeviceProfile(override)
        return activeAdaptive.get()
    }
    const latency = await (options.sampler ?? probeDeviceLatency)(options.dataDir)
    activeAdaptive = new AdaptiveDeviceProfile(undefined, resolveDeviceProfile(undefined, latency))
    return activeAdaptive.get()
}
