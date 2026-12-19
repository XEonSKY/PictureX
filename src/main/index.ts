/**
 * 主进程入口编排。
 *
 * 只负责应用级启动顺序与模块接线：路径/凭据解析在 app-paths，
 * 窗口外壳在 window-shell，引擎状态机在 engine-lifecycle，菜单/托盘在 app-menu，
 * 安全策略在 window-security，退出清理在本文件的 performShutdown。
 */
import { randomBytes } from 'node:crypto'
import { join, resolve } from 'node:path'
import { app, BrowserWindow, session } from 'electron'
import { createViewerController, parseMediaPaths } from './viewer'
import { handlePixivProtocol, registerPixivAuthProtocol, registerPixivIpc } from './pixiv'
import { configureMainLogger, mainLogger } from './util/logger'
import { setMenuLanguage } from './util/menu-labels'
import { registerAppIpc } from './ipc/app'
import type { MainIpcContext } from './ipc/context'
import { registerDataIpc } from './ipc/data'
import { registerDebugIpc } from './ipc/debug'
import { registerDialogIpc } from './ipc/dialog'
import { registerEngineStateIpc } from './ipc/engine-state'
import { registerUpdatesIpc } from './ipc/updates'
import { registerWindowIpc } from './ipc/window'
import { registerAppProtocol } from './protocols/app'
import { registerCacheProtocol } from './protocols/cache'
import { registerFileProtocol } from './protocols/file'
import { registerMediaProtocol, type MediaProtocolHandle } from './protocols/media'
import { registerPrivilegedSchemes } from './protocols/schemes'
import { createAppMenuController } from './app-menu'
import { createEngineLifecycle } from './engine-lifecycle'
import { runBackgroundSetups } from './app-background'
import { createDeveloperRuntime } from './developer-runtime'
import { performAppShutdown } from './app-shutdown'
import { readStartupSettings, resolveEngineDataDir } from './app-paths'
import {
    hardenWebContents,
    isTrustedSender,
    setTrustedRendererUrl,
    windowFrom,
} from './window-security'
import {
    createWindowShell,
    watchViewerDiagnostics,
    type WindowShellController,
} from './window-shell'
import { runSmoke } from './smoke'

registerPrivilegedSchemes()

const rendererRoot = resolve(__dirname, '../renderer')
// 只有未打包（开发）时信任外部注入的 renderer URL；打包版一旦信任，被注入的
// ELECTRON_RENDERER_URL 会让主窗口加载攻击者页面并注入 preload，直接拿到全量 IPC（SEC-02）。
const rendererUrl = app.isPackaged ? undefined : process.env['ELECTRON_RENDERER_URL']
const isDevMode = Boolean(rendererUrl) || !app.isPackaged
// 受信任的渲染入口交给安全模块托管：开发态是 dev server，正式态是 app://shell。
setTrustedRendererUrl(rendererUrl)
const isMac = process.platform === 'darwin'
const startedAt = Date.now()
const smokeMode = process.env['PX_SMOKE'] === '1'

// Electron 数据目录固定为系统 AppData 下的 XEonSKY 目录，用户不可修改。
// 必须在任何 app.getPath('userData') 之前执行。
if (isDevMode) {
    app.setName('PictureX Dev')
}
app.setPath(
    'userData',
    join(app.getPath('appData'), 'XEonSKY', isDevMode ? 'PictureX(Dev)' : 'PictureX'),
)

/** 媒体 URL 共享密钥，进程内随机生成并传给引擎。 */
const mediaSecret = randomBytes(32).toString('hex')

const startupSettings = readStartupSettings()
setMenuLanguage(startupSettings.language)
// 日志目录随数据目录确定：之后的控制台输出同时落盘，早于此时的行会补写。
configureMainLogger(join(resolveEngineDataDir(isDevMode), 'logs'))
// 关闭硬件加速必须在 app ready 之前执行，因此只能读取持久化设置决定。
if (!startupSettings.hardwareAcceleration) {
    app.disableHardwareAcceleration()
}

// Windows 任务栏与通知按 AppUserModelID 归组：打包版由安装器注册，开发版没有安装器，
// 若不显式设置就会沿用 electron.exe 的默认图标（窗口 icon 选项对任务栏归组不生效）。
if (process.platform === 'win32') {
    app.setAppUserModelId('com.xeonsky.picturex')
}

/** 独立查看器释放函数：退出时撤销文件关联、移除 IPC 并关闭窗口。 */
let viewerCleanup: (() => void) | null = null
/** 媒体协议句柄；引擎就绪后挂载独立控制通道。 */
let mediaProtocol: MediaProtocolHandle | null = null
let quitting = false
/** 退出清理是否已开始执行，避免重复进入。 */
let shutdownTask: Promise<void> | null = null
/** app ready 是否完成；macOS 可能在 ready 前投递 open-file，此时不能建 BrowserWindow（SEC-11）。 */
let appIsReady = false
/** ready 前积压的待打开文件；ready 后统一交给 viewerController。 */
const pendingOpenFiles: string[] = []
/** 退出清理是否已完成；完成后才允许真正退出。 */
let shutdownFinished = false
/** 首帧就绪回调（保留给窗口外壳，不再阻塞引擎启动）。 */
const notifyWindowReady = (): void => {}

/**
 * 主窗口外壳。
 *
 * 创建顺序：外壳 → 引擎 → 查看器 → 菜单；宿主依赖全部用闭包惰性读取，避免循环初始化。
 */
const shell: WindowShellController = createWindowShell({
    isMac,
    rendererUrl,
    smokeMode,
    startMinimized: startupSettings.window.startMinimized,
    followSystemScale: startupSettings.followSystemScale,
    closeToTray: startupSettings.window.closeToTray,
    isQuitting: () => quitting,
    isDeveloperMode: () => developerRuntime.isDeveloperMode(),
    getEngineState: () => engineLifecycle.state,
    releaseEnginePort: () => engineLifecycle.releasePort(),
    onWindowReady: notifyWindowReady,
    onRendererReady: (window) => {
        void window
        if (smokeMode) {
            void runSmoke({
                getWindow: () => shell.mainWindow,
                getEngineState: () => engineLifecycle.state,
                getEngineReadyAt: () => engineLifecycle.readyAt,
                getWindowCreatedAt: () => shell.windowCreatedAt,
                startedAt,
            })
        }
    },
})

/** 引擎生命周期控制器：状态机与直连端口都在这里。 */
const engineLifecycle = createEngineLifecycle({
    mediaSecret,
    isDevMode,
    getMainWindow: () => shell.mainWindow,
    getViewerController: () => viewerController,
    getMediaProtocol: () => mediaProtocol,
    isQuitting: () => quitting,
})

/** 独立查看器窗口控制器：窗口注册表、翻页与端口投递都在模块包内。 */
const viewerController = createViewerController({
    mediaSecret,
    rendererUrl: rendererUrl ?? null,
    isMac,
    resolveAppIconPath: shell.resolveAppIconPath,
    readBounds: () => shell.readWindowBounds('viewer'),
    rememberBounds: (window) => shell.rememberWindowBounds(window, 'viewer'),
    ensureWindowVisible: shell.ensureWindowVisible,
    applyWindowScale: (window) => shell.applyWindowScale(window),
    hardenWebContents: (contents) => hardenWebContents(contents, { isQuitting: () => quitting }),
    watchDiagnostics: watchViewerDiagnostics,
    getEngineState: () => engineLifecycle.state,
    isMainWindow: (window) => window === shell.mainWindow,
    isTrustedSender,
    deliverEnginePortTo: (contents) => engineLifecycle.deliverPortTo(contents),
})

/** 开发者运行时：开发者模式、调试 API 端口与命令行覆盖。 */
const developerRuntime = createDeveloperRuntime({
    getMainWindow: () => shell.mainWindow,
    getViewerWindow: () => viewerController.lastWindow(),
})

/** 菜单与托盘控制器。 */
const menuController = createAppMenuController({
    focusMainWindow: shell.focusMainWindow,
    navigateTo: shell.navigateTo,
    showAbout: shell.showAbout,
    quit: () => {
        quitting = true
        app.quit()
    },
    resolveIconPath: shell.resolveIconPath,
})

/** 执行退出清理并真正退出。 */
function performShutdown(): Promise<void> {
    return performAppShutdown({
        releaseViewer: () => {
            try {
                viewerCleanup?.()
            } finally {
                viewerCleanup = null
            }
        },
        shutdownEngine: engineLifecycle.shutdown,
        onFinished: () => {
            shutdownFinished = true
        },
    })
}

/** 主进程 IPC 注册共享的实时依赖；可变状态通过 getter 读取，不复制。 */
const ipcContext: MainIpcContext = {
    get engineState() {
        return engineLifecycle.state
    },
    mediaSecret,
    get mediaProtocol() {
        return mediaProtocol
    },
    get mainWindow() {
        return shell.mainWindow
    },
    isTrustedSender,
    windowFrom,
    windowStateOf: shell.windowStateOf,
    handleEnginePortRequest: engineLifecycle.handlePortRequest,
    setFollowSystemScale: shell.setFollowSystemScale,
    setCloseToTray: shell.setCloseToTray,
    applyMenuLanguage: (language) => menuController.applyLanguage(language),
    isViewerWindow: (windowId) => viewerController.hasWindow(windowId),
    applyWindowScale: shell.applyWindowScale,
    applyWindowMaterial: shell.applyWindowMaterial,
    getForcedDeveloperSettings: developerRuntime.getForcedSettings,
    applyDeveloperSettings: developerRuntime.apply,
    resolveEngineDataDir: () => resolveEngineDataDir(isDevMode),
    shutdownEngine: engineLifecycle.shutdown,
    startEngine: engineLifecycle.start,
    restartEngine: engineLifecycle.restart,
    setQuitting: (value) => {
        quitting = value
    },
    readNetworkSettings: () => readStartupSettings().network,
    log: (message: string, detail?: unknown) => mainLogger.warn('[pixiv] ' + message, detail),
}

const hasLock = app.requestSingleInstanceLock()

if (!hasLock) {
    app.quit()
} else {
    app.on('second-instance', (_event, argv) => {
        // 系统浏览器完成 Pixiv 登录后，Windows 会把 pixiv:// 回调作为新实例参数传进来。
        const protocolUrl = argv.find((arg) => arg.startsWith('pixiv://'))
        if (protocolUrl && handlePixivProtocol(protocolUrl)) {
            shell.focusMainWindow()
            return
        }
        // 单实例只做参数转发：argv 里的媒体路径全部打开，没有再聚焦主窗口。
        const paths = parseMediaPaths(argv)
        if (paths.length > 0) {
            if (!viewerController.openFromSystem(paths)) {
                shell.focusMainWindow()
            }
            return
        }
        shell.focusMainWindow()
    })

    app.on('open-file', (event, filePath) => {
        event.preventDefault()
        // macOS 在 app ready 之前就能投递 open-file；此刻建 BrowserWindow 会抛错，先入队待 ready 后消费（SEC-11）。
        if (!appIsReady) {
            pendingOpenFiles.push(filePath)
            return
        }
        if (!viewerController.openFromSystem([filePath])) {
            shell.focusMainWindow()
        }
    })

    // macOS 通过 open-url 交付自定义协议回调。
    app.on('open-url', (event, url) => {
        if (handlePixivProtocol(url)) {
            event.preventDefault()
        }
    })

    void app.whenReady().then(async () => {
        // 主进程兜底：未捕获异常/未处理拒绝统一记日志，避免静默崩溃与难排查的悬挂 Promise（SEC-10）。
        process.on('uncaughtException', (error: unknown) => {
            mainLogger.error('Uncaught exception in main process', error)
        })
        process.on('unhandledRejection', (reason: unknown) => {
            mainLogger.error('Unhandled rejection in main process', reason)
        })
        // 安全策略：应用不需要任何系统权限，统一拒绝并兜底加固所有 webContents。
        session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => {
            callback(false)
        })
        session.defaultSession.setPermissionCheckHandler(() => false)
        // Pixiv 内嵌授权使用独立持久分区，同样拒绝全部权限，避免远程页面拿到通知/媒体等授权。
        const pixivAuthSession = session.fromPartition('persist:pixiv-auth')
        pixivAuthSession.setPermissionRequestHandler((_contents, _permission, callback) => {
            callback(false)
        })
        pixivAuthSession.setPermissionCheckHandler(() => false)
        app.on('web-contents-created', (_event, contents) => {
            hardenWebContents(contents, { isQuitting: () => quitting })
        })
        // 自定义协议：app / pxasset / pxfile / pixiv。
        registerPixivAuthProtocol()
        registerAppProtocol(rendererRoot)
        mediaProtocol = registerMediaProtocol({
            mediaSecret,
            resolveEngineDataDir: () => resolveEngineDataDir(isDevMode),
        })
        registerCacheProtocol(mediaSecret, () => resolveEngineDataDir(isDevMode))
        registerFileProtocol(mediaSecret)
        // 主进程 IPC：窗口、更新、引擎、设置、调试、数据、对话框与 Pixiv。
        registerWindowIpc(ipcContext)
        registerUpdatesIpc(ipcContext)
        registerEngineStateIpc(ipcContext)
        registerAppIpc(ipcContext)
        registerDebugIpc(ipcContext)
        registerDataIpc(ipcContext)
        registerDialogIpc(ipcContext)
        registerPixivIpc(ipcContext)
        // 主窗口。
        shell.createWindow()

        // app 已就绪：标记并一次性消费 ready 前积压的 open-file，避免在 ready 前建窗抛错（SEC-11）。
        appIsReady = true
        if (pendingOpenFiles.length > 0) {
            const queued = pendingOpenFiles.splice(0)
            if (!viewerController.openFromSystem(queued)) {
                shell.focusMainWindow()
            }
        }

        // 引擎与窗口加载并行启动：端口交付由 preload 的请求队列承接，冷启动不必等首帧。
        void engineLifecycle.start().catch((error: unknown) => {
            mainLogger.error('Engine start failed', error)
        })

        // 窗口已创建：剩余组件后台装载，单个失败只记日志。
        void runBackgroundSetups({
            shell,
            menu: menuController,
            viewer: viewerController,
            checkpointEngine: () => engineLifecycle.checkpoint(),
            network: startupSettings.network,
            launchAtLogin: startupSettings.window.launchAtLogin,
            setViewerCleanup: (cleanup) => {
                viewerCleanup = cleanup
            },
            setForcedDeveloperSettings: developerRuntime.setForcedSettings,
            applyDeveloperSettings: developerRuntime.apply,
        })

        app.on('activate', () => {
            if (BrowserWindow.getAllWindows().length === 0) {
                shell.createWindow()
            }
        })
    })

    app.on('before-quit', (event) => {
        quitting = true
        menuController.destroyTray()
        if (shutdownFinished) {
            return
        }
        // 先阻止退出，等引擎把数据库关干净再放行。
        event.preventDefault()
        shutdownTask ??= performShutdown()
    })

    app.on('window-all-closed', () => {
        if (!isMac && !isDevMode) {
            app.quit()
        }
    })

    // 子进程退出统一留痕，便于排查；GPU 崩溃时关掉高级视觉降级。
    app.on('child-process-gone', (_event, details) => {
        mainLogger.error('Child process gone', {
            type: details.type,
            reason: details.reason,
            exitCode: details.exitCode,
            name: details.name ?? '',
        })
        if (details.type === 'GPU' && shell.mainWindow && !shell.mainWindow.isDestroyed()) {
            shell.applyWindowMaterial(shell.mainWindow, false)
        }
    })
}
