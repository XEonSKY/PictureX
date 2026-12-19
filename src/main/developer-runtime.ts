/**
 * 主进程开发者运行时：开发者模式开关、调试 API 端口与命令行强制覆盖。
 *
 * 入口只通过控制器读取「是否开发者模式」并应用新设置，调试服务的启停细节留在本模块。
 */
import type { BrowserWindow } from 'electron'
import type { DebugApiStatus, DeveloperSettings } from '../renderer/contracts'
import { getDebugApiPort, startDebugApi, stopDebugApi } from './debug'

/** 开发者运行时宿主依赖。 */
export interface DeveloperRuntimeHost {
    /** 取主窗口。 */
    readonly getMainWindow: () => BrowserWindow | null
    /** 取最近打开的查看器窗口。 */
    readonly getViewerWindow: () => BrowserWindow | null
}

/** 开发者运行时控制器。 */
export interface DeveloperRuntimeController {
    /** 开发者模式是否启用。 */
    readonly isDeveloperMode: () => boolean
    /** 读取命令行强制覆盖的开发者选项。 */
    readonly getForcedSettings: () => Partial<DeveloperSettings>
    /** 记录命令行强制覆盖的开发者选项。 */
    readonly setForcedSettings: (settings: Partial<DeveloperSettings>) => void
    /** 应用开发者选项：切换 F12 支持并同步调试 API。 */
    readonly apply: (settings: DeveloperSettings) => void
}

/**
 * 创建开发者运行时控制器。
 *
 * @param host 宿主依赖
 * @returns 控制器
 */
export function createDeveloperRuntime(host: DeveloperRuntimeHost): DeveloperRuntimeController {
    let developerMode = false
    let developerApiPort: number | null = null
    let forcedDeveloperSettings: Partial<DeveloperSettings> = {}

    /** 按期望端口启动或停止本地调试 API。 */
    async function syncDebugApi(): Promise<void> {
        if (developerApiPort === null) {
            if (getDebugApiPort() !== null) {
                await stopDebugApi()
            }
            return
        }
        if (getDebugApiPort() === developerApiPort) {
            return
        }
        const status: DebugApiStatus | null = await startDebugApi({
            port: developerApiPort,
            getWindow: host.getMainWindow,
            getViewerWindow: host.getViewerWindow,
            // 开发者模式开放脚本与 DOM 读取，省去反复截图；打包版仍由 PX_ALLOW_EVAL 单独控制。
            allowScripts: () => developerMode || process.env['PX_ALLOW_EVAL'] === '1',
        })
        if (!status) {
            developerApiPort = null
        }
    }

    return {
        isDeveloperMode: () => developerMode,
        getForcedSettings: () => forcedDeveloperSettings,
        setForcedSettings: (settings) => {
            forcedDeveloperSettings = settings
        },
        apply: (settings) => {
            developerMode = settings.developerMode
            developerApiPort = settings.debugApiPort
            void syncDebugApi()
        },
    }
}
