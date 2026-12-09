import { getSettingsRoute, updateSettingsRoute } from '@picturex/contracts'
import { loadSettings, saveSettings } from '@picturex/core/settings'
import { configureNetwork } from '@picturex/core/net/proxy'
import { configureMirror } from '@picturex/core/net/mirror'
import { type Router } from '@picturex/contracts'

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
 * @param router 路由器
 * @param deps 引擎共享能力
 * @returns 无
 */
export function registerSettingsRoutes(router: Router, deps: SettingsRouteDeps): void {
    const { options, logger } = deps

    router.get(getSettingsRoute, () => loadSettings(options.dataDir))

    router.patch(updateSettingsRoute, (ctx) => {
        const saved = saveSettings(options.dataDir, ctx.body)
        configureNetwork(saved)
        configureMirror(saved)
        logger.info('Settings updated', { theme: saved.theme, language: saved.language })
        return saved
    })
}
