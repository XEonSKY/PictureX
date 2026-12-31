/**
 * 窗口创建后的后台组件装配。
 *
 * 菜单/托盘、协议关联、代理、登录项、自动更新、电源/显示器监听与开发者选项
 * 都在这里按 `Promise.allSettled` 并行装载；独立查看器 IPC 与启动媒体参数
 * 在 index.ts 建窗前已经处理。
 * 单个组件失败只记日志，不影响其余组件与引擎启动。
 */
import { BrowserWindow, powerMonitor, screen } from 'electron'
import type { DeveloperSettings, NetworkSettings } from '../renderer/contracts'
import { getConfigStore } from './service'
import { appConfigPath } from './util/app-config'
import { mainLogger } from './util/logger'
import { applyLoginItem, applySessionProxy } from './ipc/app'
import { parseDeveloperArgs, readPersistedDeveloperSettings } from './debug'
import { resolveConfigDir } from './app-paths'
import { notifyUpdateSettingsChanged, setupAutoUpdates } from './updates'
import type { AppMenuController } from './app-menu'
import type { WindowShellController } from './window-shell'

/** 后台装配需要的宿主能力。 */
export interface AppBackgroundHost {
    /** 主窗口外壳。 */
    readonly shell: WindowShellController
    /** 菜单与托盘控制器。 */
    readonly menu: AppMenuController
    /** 进入休眠前让引擎落检查点。 */
    readonly checkpointEngine: () => void
    /** 启动时的代理设置。 */
    readonly network: NetworkSettings
    /** 是否随系统登录启动。 */
    readonly launchAtLogin: boolean
    /** 记录命令行强制覆盖的开发者选项。 */
    readonly setForcedDeveloperSettings: (settings: Partial<DeveloperSettings>) => void
    /** 应用开发者选项并同步调试 API。 */
    readonly applyDeveloperSettings: (settings: DeveloperSettings) => void
}

/**
 * 并行装载全部后台组件。
 *
 * @param host 宿主能力
 * @returns 全部组件尝试完成后的 Promise
 */
export function runBackgroundSetups(host: AppBackgroundHost): Promise<void> {
    const { shell, menu } = host
    const setups: Array<() => void> = [
        () => menu.buildApplicationMenu(),
        () => menu.registerFileAssociation(),
        () => {
            void applySessionProxy(host.network).catch((error: unknown) => {
                mainLogger.warn(
                    'app session proxy failed',
                    error instanceof Error ? error.message : error,
                )
            })
        },
        () => applyLoginItem(host.launchAtLogin),
        () => menu.createTray(),
        () => {
            const updateConfig = getConfigStore(appConfigPath(resolveConfigDir()))
            setupAutoUpdates({
                channel: () => updateConfig.get('updates.channel'),
                autoUpdate: () => updateConfig.get('updates.auto'),
            })
            updateConfig.subscribe((_settings, changed) => {
                if (changed.includes('updates.auto') || changed.includes('updates.channel')) {
                    notifyUpdateSettingsChanged()
                }
            })
        },
        () => {
            // 休眠恢复与显示器变化后把窗口拉回可见区域，并通知渲染层重新拉取数据。
            powerMonitor.on('resume', () => {
                shell.ensureWindowVisible(shell.mainWindow)
                shell.mainWindow?.webContents.send('app:resume')
            })
            // 进入休眠前让引擎把 app.db 的 WAL 落盘，降低长时间挂起/异常断电的恢复成本。
            powerMonitor.on('suspend', () => host.checkpointEngine())
            powerMonitor.on('unlock-screen', () => {
                shell.mainWindow?.webContents.send('app:resume')
            })
            screen.on('display-removed', () => {
                for (const window of BrowserWindow.getAllWindows()) {
                    shell.ensureWindowVisible(window)
                }
            })
            screen.on('display-metrics-changed', () => {
                shell.ensureWindowVisible(shell.mainWindow)
                for (const window of BrowserWindow.getAllWindows()) {
                    shell.applyWindowScale(window)
                }
            })
        },
        () => {
            const persistedDeveloper = readPersistedDeveloperSettings(resolveConfigDir())
            const forcedDeveloperSettings = parseDeveloperArgs(process.argv.slice(1))
            host.setForcedDeveloperSettings(forcedDeveloperSettings)
            host.applyDeveloperSettings({
                developerMode:
                    forcedDeveloperSettings.developerMode ?? persistedDeveloper.developerMode,
                debugApiPort:
                    forcedDeveloperSettings.debugApiPort === undefined
                        ? persistedDeveloper.debugApiPort
                        : forcedDeveloperSettings.debugApiPort,
            })
        },
    ]
    return Promise.allSettled(setups.map(async (setup) => setup())).then((results) => {
        for (const result of results) {
            if (result.status === 'rejected') {
                mainLogger.error('Background component setup failed', result.reason)
            }
        }
    })
}
