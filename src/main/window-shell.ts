/**
 * 主窗口外壳。
 *
 * 负责主窗口的创建、缩放、材质、位置记忆、聚焦/导航与关于对话框。
 * 窗口的可变状态（主窗口引用、渲染是否就绪、系统缩放/关闭到托盘开关）都由本模块持有，
 * 入口文件只通过控制器暴露的方法访问。
 */
import { app, BrowserWindow, dialog, nativeTheme, screen } from 'electron'
import { clamp } from 'es-toolkit'
import type { EngineConnectionState, PictureXWindowState } from '../renderer/contracts'
import { textValue } from '../renderer/contracts'
import { enginePortChannels } from '../renderer/contracts/window-api'
import { join } from 'node:path'
import { mainLogger } from './util/logger'
import { resolveIconFile, type IconPathContext } from './util/tray-icon'
import {
    readWindowBounds,
    saveWindowBounds,
    type WindowBoundsRect,
    type WindowBoundsSlot,
} from './util/window-bounds'
import { hardenWebContents } from './window-security'

/** 主窗口外壳的宿主依赖。 */
export interface WindowShellHost {
    /** 是否为 macOS。 */
    readonly isMac: boolean
    /** 开发态渲染入口地址；打包版为 undefined。 */
    readonly rendererUrl: string | undefined
    /** 是否运行冒烟模式。 */
    readonly smokeMode: boolean
    /** 是否在启动完成后保持主窗口隐藏。 */
    readonly startMinimized: boolean
    /** 初始「跟随系统缩放」开关。 */
    readonly followSystemScale: boolean
    /** 初始「关闭到托盘」开关。 */
    readonly closeToTray: boolean
    /** 应用是否正在退出。 */
    readonly isQuitting: () => boolean
    /** 开发者模式是否启用（控制 F12 / Ctrl+Shift+I 打开开发者工具）。 */
    readonly isDeveloperMode: () => boolean
    /** 当前引擎连接状态。 */
    readonly getEngineState: () => EngineConnectionState
    /** 释放引擎直连端口（窗口关闭后旧端口失效）。 */
    readonly releaseEnginePort: () => void
    /** 首帧就绪：放行引擎启动。 */
    readonly onWindowReady: () => void
    /** 渲染层 did-finish-load 回调（发送引擎状态、触发冒烟）。 */
    readonly onRendererReady: (window: BrowserWindow) => void
}

/** 主窗口外壳控制器。 */
export interface WindowShellController {
    /** 当前主窗口；尚未创建或已关闭时为 null。 */
    readonly mainWindow: BrowserWindow | null
    /** 主窗口创建时间戳（毫秒）。 */
    readonly windowCreatedAt: number
    /** 创建主窗口。 */
    readonly createWindow: () => void
    /** 聚焦或重建主窗口。 */
    readonly focusMainWindow: () => void
    /** 打开主窗口并切换到指定视图。 */
    readonly navigateTo: (view: string) => void
    /** 显示关于对话框。 */
    readonly showAbout: () => void
    /** 按「跟随系统缩放」设置调整窗口缩放。 */
    readonly applyWindowScale: (window: BrowserWindow, force?: boolean) => void
    /** 按高级视觉开关切换窗口材质与底色。 */
    readonly applyWindowMaterial: (window: BrowserWindow, advancedVisuals: boolean) => void
    /** 把窗口移回可见区域。 */
    readonly ensureWindowVisible: (window: BrowserWindow | null) => void
    /** 记录窗口位置与大小。 */
    readonly rememberWindowBounds: (window: BrowserWindow | null, slot: WindowBoundsSlot) => void
    /** 读取窗口位置与大小。 */
    readonly readWindowBounds: (slot: WindowBoundsSlot) => WindowBoundsRect | null
    /** 读取窗口状态快照。 */
    readonly windowStateOf: (window: BrowserWindow) => PictureXWindowState
    /** 解析图标文件路径。 */
    readonly resolveIconPath: (relative: string) => string
    /** 解析应用图标路径。 */
    readonly resolveAppIconPath: () => string
    /** 更新「跟随系统缩放」开关。 */
    readonly setFollowSystemScale: (value: boolean) => void
    /** 更新「关闭到托盘」开关。 */
    readonly setCloseToTray: (value: boolean) => void
}

/**
 * 判断当前系统能否绘制窗口材质（Windows 亚克力 / macOS vibrancy）。
 *
 * Windows 只有 11 22H2（build 22621）及以上支持 `backgroundMaterial`，
 * 低版本上强行透明会得到一张没有模糊的透底窗口，因此按版本回落为不透明。
 *
 * @param isMac 是否为 macOS
 * @returns 支持返回 true
 */
export function supportsWindowMaterial(isMac: boolean): boolean {
    if (isMac) {
        return true
    }
    if (process.platform !== 'win32') {
        return false
    }
    const build = Number(process.getSystemVersion().split('.')[2] ?? '0')
    return Number.isFinite(build) && build >= 22621
}

/**
 * 读取窗口状态快照。
 *
 * @param window 目标窗口
 * @returns 窗口状态
 */
export function windowStateOf(window: BrowserWindow): PictureXWindowState {
    return {
        maximized: window.isMaximized(),
        minimized: window.isMinimized(),
        fullscreen: window.isFullScreen(),
        focused: window.isFocused(),
    }
}

/**
 * 把窗口状态广播给渲染层。
 *
 * @param window 目标窗口
 * @returns 无
 */
export function broadcastWindowState(window: BrowserWindow): void {
    if (window.isDestroyed()) {
        return
    }
    const state = windowStateOf(window)
    window.webContents.send('window:state-changed', state)
    window.webContents.send('window:maximized-changed', state.maximized)
}

/**
 * 开发期把查看器窗口的加载失败与控制台输出转发到主进程终端。
 *
 * 独立窗口没有调试 API 入口，白屏时只能靠这层转发定位原因；打包版不挂载。
 *
 * @param target 目标窗口
 * @returns 无
 */
export function watchViewerDiagnostics(target: BrowserWindow): void {
    if (app.isPackaged) {
        return
    }
    target.webContents.on('console-message', (event) => {
        const detail = event as unknown as { level?: string; message?: string }
        mainLogger.info('[viewer:console]', {
            level: detail.level ?? '',
            message: detail.message ?? textValue(event),
        })
    })
    target.webContents.on('did-fail-load', (_event, code, description, url) => {
        mainLogger.info('[viewer:fail-load]', { code, description, url })
    })
    target.webContents.on('preload-error', (_event, path, error) => {
        mainLogger.info('[viewer:preload]', { path, message: error.message })
    })
}

/**
 * 创建主窗口外壳控制器。
 *
 * @param host 宿主依赖
 * @returns 控制器
 */
export function createWindowShell(host: WindowShellHost): WindowShellController {
    const { isMac } = host
    let mainWindow: BrowserWindow | null = null
    let rendererReady = false
    let windowCreatedAt = 0
    let followSystemScale = host.followSystemScale
    let closeToTray = host.closeToTray

    /**
     * 按「跟随系统缩放」设置调整窗口缩放。
     *
     * 跟随系统时交由 Chromium 使用设备缩放，并保留用户手动缩放；
     * 关闭后把缩放折算为 `1 / scaleFactor`，让界面按 100% 物理像素呈现。
     *
     * @param window 目标窗口
     * @param force 为 true 时即使跟随系统也重置为默认缩放
     * @returns 无
     */
    function applyWindowScale(window: BrowserWindow, force = false): void {
        if (window.isDestroyed() || (followSystemScale && !force)) {
            return
        }
        const { scaleFactor } = screen.getDisplayMatching(window.getBounds())
        const factor = followSystemScale ? 1 : 1 / (scaleFactor > 0 ? scaleFactor : 1)
        if (Math.abs(window.webContents.getZoomFactor() - factor) > 0.001) {
            window.webContents.setZoomFactor(factor)
        }
    }

    /**
     * 按高级视觉开关切换窗口材质与底色。
     *
     * @param window 目标窗口
     * @param advancedVisuals 是否启用高级视觉
     * @returns 无
     */
    function applyWindowMaterial(window: BrowserWindow, advancedVisuals: boolean): void {
        if (window.isDestroyed() || !supportsWindowMaterial(isMac)) {
            return
        }
        const solid = nativeTheme.shouldUseDarkColors ? '#0b0d12' : '#ffffff'
        try {
            if (isMac) {
                window.setVibrancy(advancedVisuals ? 'under-window' : null)
            } else {
                window.setBackgroundMaterial(advancedVisuals ? 'acrylic' : 'none')
            }
            window.setBackgroundColor(advancedVisuals ? '#00000000' : solid)
        } catch {
            // 旧系统或远程会话下材质不可用，保持创建时的底色即可。
        }
    }

    /**
     * 解析图标文件路径。
     *
     * @param relative `build` 目录内的相对路径
     * @returns 存在的绝对路径；均不存在时返回首选路径
     */
    function resolveIconPath(relative: string): string {
        const context: IconPathContext = {
            packaged: app.isPackaged,
            resourcesPath: process.resourcesPath,
            appPath: app.getAppPath(),
            mainDir: __dirname,
        }
        return resolveIconFile(relative, context)
    }

    /**
     * 解析应用图标路径。
     *
     * @returns 图标绝对路径
     */
    function resolveAppIconPath(): string {
        return resolveIconPath(process.platform === 'win32' ? 'icon.ico' : 'icon.png')
    }

    /**
     * 窗口位置表的路径：放在 Chromium 的 userData 里，不写引擎数据目录。
     *
     * @returns 绝对路径
     */
    function windowBoundsFile(): string {
        return join(app.getPath('userData'), 'window-bounds.json')
    }

    /**
     * 关闭窗口前记录位置与大小。
     *
     * @param window 目标窗口
     * @param slot 窗口槽位
     * @returns 无
     */
    function rememberWindowBounds(window: BrowserWindow | null, slot: WindowBoundsSlot): void {
        if (!window || window.isDestroyed()) {
            return
        }
        if (window.isMaximized() || window.isFullScreen() || window.isMinimized()) {
            return
        }
        saveWindowBounds(windowBoundsFile(), slot, window.getBounds())
    }

    /**
     * 把窗口移回可见区域，处理显示器断开或分辨率变化。
     *
     * @param window 目标窗口
     * @returns 无
     */
    function ensureWindowVisible(window: BrowserWindow | null): void {
        if (!window || window.isDestroyed()) {
            return
        }
        const bounds = window.getBounds()
        const display = screen.getDisplayMatching(bounds)
        const area = display.workArea
        const width = Math.min(bounds.width, area.width)
        const height = Math.min(bounds.height, area.height)
        const x = clamp(bounds.x, area.x, area.x + area.width - width)
        const y = clamp(bounds.y, area.y, area.y + area.height - height)
        if (
            x !== bounds.x ||
            y !== bounds.y ||
            width !== bounds.width ||
            height !== bounds.height
        ) {
            window.setBounds({ x, y, width, height })
        }
    }

    /**
     * 创建无边框主窗口。
     *
     * @returns 无
     */
    function createWindow(): void {
        rendererReady = false
        windowCreatedAt = Date.now()
        const savedBounds = readWindowBounds(windowBoundsFile(), 'main')
        mainWindow = new BrowserWindow({
            ...(savedBounds ?? { width: 1200, height: 800 }),
            minWidth: 360,
            minHeight: 240,
            show: false,
            frame: isMac,
            titleBarStyle: isMac ? 'hiddenInset' : 'default',
            icon: resolveAppIconPath(),
            /*
             * 不用 transparent: true：Windows 上那会把窗口变成分层窗口，
             * 最小化/最大化过渡、阴影、贴边吸附与系统菜单一并失效。
             * 高级视觉的透明底改由系统材质（Windows 亚克力 / macOS vibrancy）提供，
             * 网页自身保持透明即可透出材质。
             */
            thickFrame: true,
            // 深色主题下白底会在首帧闪白；有系统材质时用全透明底色让材质透出来。
            backgroundColor: supportsWindowMaterial(isMac)
                ? '#00000000'
                : nativeTheme.shouldUseDarkColors
                  ? '#0b0d12'
                  : '#ffffff',
            ...(supportsWindowMaterial(isMac) && !isMac
                ? { backgroundMaterial: 'acrylic' as const }
                : {}),
            ...(supportsWindowMaterial(isMac) && isMac
                ? { vibrancy: 'under-window' as const }
                : {}),
            webPreferences: {
                preload: join(__dirname, '../preload/index.js'),
                contextIsolation: true,
                sandbox: true,
                nodeIntegration: false,
                spellcheck: false,
            },
        })

        mainWindow.once('ready-to-show', () => {
            if (!host.smokeMode && !host.startMinimized) {
                mainWindow?.show()
            }
            // 首帧已就绪：放行引擎启动与首次数据同步。
            host.onWindowReady()
        })
        // 渲染层加载失败时不会触发 ready-to-show，也要放行引擎启动，避免整个应用停在 connecting。
        mainWindow.webContents.once('did-fail-load', () => {
            host.onWindowReady()
        })
        // 兜底：即使首帧长期未就绪，也不能让引擎永远不启动。
        const windowReadyFallback = setTimeout(() => host.onWindowReady(), 8000)
        windowReadyFallback.unref()
        mainWindow.once('closed', () => clearTimeout(windowReadyFallback))
        // 首帧前先按保存的位置摆好，避免用户看到窗口先出现在默认位置再跳。
        ensureWindowVisible(mainWindow)
        mainWindow.on('close', () => {
            rememberWindowBounds(mainWindow, 'main')
        })
        hardenWebContents(mainWindow.webContents, { isQuitting: host.isQuitting })
        mainWindow.webContents.on('did-finish-load', () => {
            rendererReady = true
            const window = mainWindow
            if (window) {
                applyWindowScale(window)
                host.onRendererReady(window)
            }
            mainWindow?.webContents.send(enginePortChannels.state, host.getEngineState())
        })

        // 原生窗口事件统一广播：最大化/最小化/全屏/焦点，渲染层据此同步自绘窗口按钮与标题栏状态。
        const notifyWindowState = (): void => {
            const window = mainWindow
            if (window) {
                broadcastWindowState(window)
            }
        }
        mainWindow.on('maximize', notifyWindowState)
        mainWindow.on('unmaximize', notifyWindowState)
        mainWindow.on('minimize', notifyWindowState)
        mainWindow.on('restore', notifyWindowState)
        mainWindow.on('enter-full-screen', notifyWindowState)
        mainWindow.on('leave-full-screen', notifyWindowState)
        mainWindow.on('focus', notifyWindowState)
        mainWindow.on('blur', notifyWindowState)

        mainWindow.webContents.on('before-input-event', (event, input) => {
            if (!host.isDeveloperMode() || input.type !== 'keyDown') {
                return
            }
            const key = input.key.toLowerCase()
            if (input.key === 'F12' || (input.control && input.shift && key === 'i')) {
                event.preventDefault()
                mainWindow?.webContents.toggleDevTools()
                return
            }
        })

        mainWindow.on('close', (event) => {
            if (closeToTray && !host.isQuitting()) {
                event.preventDefault()
                mainWindow?.hide()
            }
        })

        mainWindow.on('closed', () => {
            mainWindow = null
            // 关窗后渲染上下文销毁，旧端口失效；再次打开窗口需重新握手。
            host.releaseEnginePort()
        })

        const entryUrl = host.rendererUrl ?? 'app://shell'
        // loadURL 失败（协议未就绪、渲染进程异常等）必须记日志而非裸 void 丢弃，否则白屏无从定位（SEC-10）。
        void mainWindow.loadURL(entryUrl).catch((error: unknown) => {
            mainLogger.error('Main window load failed', {
                url: entryUrl,
                message: error instanceof Error ? error.message : String(error),
            })
        })
    }

    return {
        get mainWindow() {
            return mainWindow
        },
        get windowCreatedAt() {
            return windowCreatedAt
        },
        createWindow,
        focusMainWindow: () => {
            if (!mainWindow) {
                createWindow()
                return
            }
            if (mainWindow.isMinimized()) {
                mainWindow.restore()
            }
            mainWindow.show()
            mainWindow.focus()
        },
        navigateTo: (view: string) => {
            if (!mainWindow) {
                createWindow()
            }
            const window = mainWindow
            if (!window) {
                return
            }
            if (window.isMinimized()) {
                window.restore()
            }
            window.show()
            window.focus()
            const send = (): void => {
                mainWindow?.webContents.send('app:navigate', view)
            }
            if (rendererReady) {
                send()
            } else {
                mainWindow?.webContents.once('did-finish-load', send)
            }
        },
        showAbout: () => {
            const electron = process.versions.electron ?? ''
            const chrome = process.versions.chrome ?? ''
            void dialog.showMessageBox({
                type: 'info',
                title: '关于 PictureX',
                message: 'PictureX',
                detail: `版本 ${app.getVersion()}\nElectron ${electron}\nChromium ${chrome}`,
                buttons: ['确定'],
                noLink: true,
            })
        },
        applyWindowScale,
        applyWindowMaterial,
        ensureWindowVisible,
        rememberWindowBounds,
        readWindowBounds: (slot) => readWindowBounds(windowBoundsFile(), slot),
        windowStateOf,
        resolveIconPath,
        resolveAppIconPath,
        setFollowSystemScale: (value) => {
            followSystemScale = value
        },
        setCloseToTray: (value) => {
            closeToTray = value
        },
    }
}
