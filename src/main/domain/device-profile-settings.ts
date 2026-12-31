import type { Settings } from '../../renderer/contracts'
import {
    getActiveDeviceProfile,
    resolveDeviceProfile,
    setActiveDeviceProfile,
    type DeviceProfile,
} from '../data/io/device-profile'

/** 影响活动设备配置的设置字段。 */
export type DeviceProfileSettings = Pick<
    Settings,
    'deviceProfile' | 'concurrencyLimit' | 'lowResourceMode'
>

/** 低资源模式下预读窗口的上限（64KB），避免小内存/慢盘额外占用缓存。 */
const LOW_RESOURCE_READ_AHEAD_BYTES = 64 * 1024

/**
 * 把并发上限限制到设备配置的读写并发上。
 *
 * @param value 设备配置里的并发值
 * @param ceiling 用户设置的并发上限；0 表示不限制
 * @returns 收敛后的并发（至少 1）
 */
function capConcurrency(value: number, ceiling: number): number {
    const bounded = ceiling > 0 ? Math.min(value, ceiling) : value
    return Math.max(1, bounded)
}

/**
 * 计算设置生效后的设备配置（纯函数，供设置路由与单测共用）。
 *
 * 规则：设备类型覆盖只在非 auto 时替换介质；并发上限按字段收敛；
 * 低资源模式压到单并发、关闭 mmap 并缩短预读，优先级高于其它宽松取值。
 *
 * @param base 基础介质配置（启动探测结果或显式覆盖解析出的配置）
 * @param settings 当前设置快照
 * @returns 生效的设备配置
 */
export function resolveEffectiveDeviceProfile(
    base: DeviceProfile,
    settings: DeviceProfileSettings,
): DeviceProfile {
    if (settings.lowResourceMode) {
        return {
            ...base,
            analysisConcurrency: 1,
            importConcurrency: 1,
            readConcurrency: 1,
            readAheadBytes: Math.min(base.readAheadBytes, LOW_RESOURCE_READ_AHEAD_BYTES),
            mmapEnabled: false,
        }
    }
    const ceiling = settings.concurrencyLimit
    return {
        ...base,
        analysisConcurrency: capConcurrency(base.analysisConcurrency, ceiling),
        importConcurrency: capConcurrency(base.importConcurrency, ceiling),
        readConcurrency: capConcurrency(base.readConcurrency, ceiling),
    }
}

/**
 * 按设置选择基础介质配置：auto 沿用启动探测结果，显式值强制对应介质。
 *
 * @param initialProfile 启动探测或环境变量决定的初始配置
 * @param settings 当前设置快照
 * @returns 基础介质配置
 */
export function resolveBaseDeviceProfile(
    initialProfile: DeviceProfile,
    settings: Pick<Settings, 'deviceProfile'>,
): DeviceProfile {
    if (settings.deviceProfile === 'auto') {
        return initialProfile
    }
    return resolveDeviceProfile(settings.deviceProfile)
}

/**
 * 判断两份设备配置是否等价。
 *
 * @param left 配置一
 * @param right 配置二
 * @returns 等价时为 true
 */
export function isSameDeviceProfile(left: DeviceProfile, right: DeviceProfile): boolean {
    return (
        left.kind === right.kind &&
        left.analysisConcurrency === right.analysisConcurrency &&
        left.importConcurrency === right.importConcurrency &&
        left.readConcurrency === right.readConcurrency &&
        left.readAheadBytes === right.readAheadBytes &&
        left.writeBatchRows === right.writeBatchRows &&
        left.mmapEnabled === right.mmapEnabled
    )
}

/**
 * 把设置生效到运行期活动设备配置。
 *
 * 只在与当前配置不同时才安装，避免覆盖运行期延迟自适应降级后的状态。
 *
 * @param initialProfile 启动时决定的初始配置
 * @param settings 当前设置快照
 * @param options 可注入的活动配置访问器（测试用）
 * @returns 生效后的设备配置
 */
export function applyDeviceProfileSettings(
    initialProfile: DeviceProfile,
    settings: DeviceProfileSettings,
    options: {
        read?: () => DeviceProfile
        install?: (profile: DeviceProfile) => void
    } = {},
): DeviceProfile {
    const read = options.read ?? getActiveDeviceProfile
    const install = options.install ?? setActiveDeviceProfile
    const base = resolveBaseDeviceProfile(initialProfile, settings)
    const effective = resolveEffectiveDeviceProfile(base, settings)
    if (!isSameDeviceProfile(read(), effective)) {
        install(effective)
    }
    return effective
}
