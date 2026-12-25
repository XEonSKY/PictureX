import {
    createEngine as createBaseEngine,
    type Engine,
    type EngineOptions,
} from '../../src/main/kernel'
import { defaultSettings, loadSettings, saveSettings } from '../../src/main/data/settings'
import { configVersion } from '../../src/main/service'

export { configVersion, defaultSettings, loadSettings }
export type { Engine }

/**
 * 创建 Pixiv 路由级集成测试内核，固定网络环境。
 *
 * Pixiv 已随内核启动自动注册，这里只负责固定「不代理 + 直连」。
 * 路由级用例一律用 `fetch` 桩替代上游，因此固定「不代理 + 直连」：
 * 否则机器上存在 `HTTP(S)_PROXY` 时网络层会改走 undici 代理，绕过桩直连外网导致用例超时。
 * 需要验证代理行为的用例应自行落盘设置后再创建内核。
 *
 * @param options 内核选项
 * @returns 内核实例
 */
export function createEngine(options: EngineOptions): Promise<Engine> {
    const current = loadSettings(options.dataDir)
    saveSettings(options.dataDir, {
        ...current,
        proxyMode: 'none',
        pixivConnection: 'direct',
    })
    return createBaseEngine(options)
}
