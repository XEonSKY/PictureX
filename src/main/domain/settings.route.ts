import { getSettingsRoute, updateSettingsRoute } from '../../renderer/contracts'
import type { Settings } from '../../renderer/contracts'
import { loadSettings, saveSettings } from '../data/settings'
import { configureNetwork } from '../data/net/proxy'
import { getActiveDeviceProfile } from '../data/io/device-profile'
import { type Router } from '../../renderer/contracts'
import { applyDeviceProfileSettings } from './device-profile-settings'

/**
 * 设置读取与更新路由。
 *
 * 依赖由引擎在创建时注入，模块内不保存任何可变状态。
 */
export interface SettingsRouteDeps {
    options: { dataDir: string }
    logger: {
        debug: (message: string, meta?: unknown) => void
        info: (message: string, meta?: unknown) => void
        warn: (message: string, meta?: unknown) => void
        error: (message: string, meta?: unknown) => void
    }
}

/**
 * 注册设置读取与更新路由。
 *
 * 注册时立即按已持久化设置安装设备配置覆盖，使启动后的读写路径即使用用户选择；
 * 更新设置时同步重算，避免重启才生效。
 *
 * @param router 路由器
 * @param deps 引擎共享能力
 * @returns 无
 */
export function registerSettingsRoutes(router: Router, deps: SettingsRouteDeps): void {
    const { options, logger } = deps
    // 内核在注册路由前已按 PX_DEVICE_PROFILE/延迟采样初始化活动配置；这里记住它作为 auto 的基线。
    const initialProfile = getActiveDeviceProfile()

    /**
     * 把设置里的低资源模式/并发上限/设备覆盖应用到活动配置。
     *
     * @param settings 最新设置
     * @returns 无
     */
    const applyRuntimeProfile = (settings: Settings): void => {
        const effective = applyDeviceProfileSettings(initialProfile, settings)
        logger.debug('Device profile resolved from settings', {
            kind: effective.kind,
            lowResourceMode: settings.lowResourceMode,
            concurrencyLimit: settings.concurrencyLimit,
        })
    }

    try {
        applyRuntimeProfile(loadSettings(options.dataDir))
    } catch (error) {
        logger.warn('Failed to apply persisted device profile settings', error)
    }

    router.on(getSettingsRoute, () => loadSettings(options.dataDir))

    router.on(updateSettingsRoute, (ctx) => {
        const saved = saveSettings(options.dataDir, ctx.body)
        configureNetwork(saved)
        applyRuntimeProfile(saved)
        logger.info('Settings updated', {
            theme: saved.theme,
            language: saved.language,
            lowResourceMode: saved.lowResourceMode,
        })
        return saved
    })
}
