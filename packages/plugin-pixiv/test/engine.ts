import {
    createEngine as createBaseEngine,
    defaultSettings,
    loadSettings,
    saveSettings,
    type Engine,
    type EngineOptions,
} from '@picturex/engine'
import { configVersion } from '@picturex/runtime'
import { createPixivEnginePlugin } from '../src/index.ts'

export { configVersion, defaultSettings, loadSettings }
export type { Engine }

/**
 * 创建装载了 Pixiv 插件的内核，供路由级集成测试使用。
 *
 * 路由级用例一律用 `fetch` 桩替代上游，因此固定「不代理 + 直连」：
 * 否则机器上存在 `HTTP(S)_PROXY` 时网络层会改走 undici 代理，绕过桩直连外网导致用例超时。
 * 需要验证代理行为的用例应自行落盘设置后再创建内核。
 *
 * @param options 内核选项
 * @returns 内核实例
 */
export function createEngine(options: EngineOptions): Promise<Engine> {
    // 路由级用例需要 Pixiv 路由始终可用；插件开关默认关闭，先落盘开启再创建内核。
    const current = loadSettings(options.dataDir)
    saveSettings(options.dataDir, {
        ...current,
        pixivEnabled: true,
        proxyMode: 'none',
        pixivConnection: 'direct',
    })
    return createBaseEngine({
        ...options,
        externalPlugins: [...(options.externalPlugins ?? []), createPixivEnginePlugin()],
    })
}
