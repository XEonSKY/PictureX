import { randomBytes } from 'node:crypto'
import { configureMainLogger, mainLogger } from './lib/logger'
import { clamp } from 'es-toolkit'
import {
    app,
    BrowserWindow,
    dialog,
    Menu,
    MessageChannelMain,
    nativeImage,
    nativeTheme,
    powerMonitor,
    protocol,
    safeStorage,
    screen,
    session,
    Tray,
    utilityProcess,
} from 'electron'
import type { UtilityProcess, WebContents } from 'electron'
import type {
    DebugApiStatus,
    DeveloperSettings,
    EngineConnectionState,
    NetworkSettings,
    PictureXWindowState,
    WindowBehaviorSettings,
} from '@picturex/contracts'
import { enginePortChannels } from '@picturex/contracts/window-api'
import {
    getDebugApiPort,
    parseDeveloperArgs,
    readPersistedDeveloperSettings,
    startDebugApi,
    stopDebugApi,
} from './debug'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { applyLoginItem, applySessionProxy, registerAppIpc } from './ipc/app'
import { registerDataIpc } from './ipc/data'
import type { MainIpcContext } from './ipc/context'
import { registerDebugIpc } from './ipc/debug'
import { registerDialogIpc } from './ipc/dialog'
import { registerEngineStateIpc } from './ipc/engine-state'
import {
    handlePixivProtocol,
    registerPixivAuthProtocol,
    registerPixivIpc,
} from '@picturex/plugin-pixiv/main'
import { registerUpdatesIpc } from './ipc/updates'
import { registerWindowIpc } from './ipc/window'
import { isSameAppUrl } from './lib/app-url'
import { appConfigPath } from './lib/app-config'
import { menuText, setMenuLanguage } from './lib/menu-labels'
import {
    createConfigStore,
    createPluginHost,
    getConfigStore,
    setRuntimeLogger,
} from '@picturex/runtime'
import { resolveEngineDataLocation } from './lib/data-location'
import { defaultEngineDataDir, legacyEngineDataDirs } from './lib/data-dirs'
import { resolveIconFile, type IconPathContext, trayIconPlan } from './lib/tray-icon'
import { readWindowBounds, saveWindowBounds, type WindowBoundsSlot } from './lib/window-bounds'
import { shouldDeliverEnginePort } from './lib/engine-handshake'
import {
    createViewerController,
    createViewerPlugin,
    parseMediaPaths,
} from '@picturex/plugin-viewer'
import { createMainPlugin } from './plugins/main-plugin'
import { registerAppProtocol } from './protocols/app'
import { registerCacheProtocol } from './protocols/cache'
import { registerFileProtocol } from './protocols/file'
import { registerMediaProtocol, type MediaProtocolHandle } from './protocols/media'
import { join, resolve } from 'node:path'
import { setupAutoUpdates, stopAutoUpdates } from './updates'

protocol.registerSchemesAsPrivileged([
    {
        scheme: 'app',
        privileges: {
            standard: true,
            secure: true,
            supportFetchAPI: true,
            stream: true,
        },
    },
    {
        // 编辑器的画布需要读取原图字节，pxasset 必须允许跨源取图，否则画布会被污染。
        scheme: 'pxasset',
        privileges: {
            standard: true,
            secure: true,
            supportFetchAPI: true,
            stream: true,
            corsEnabled: true,
        },
    },
    {
        scheme: 'pxcache',
        privileges: {
            standard: true,
            secure: true,
            supportFetchAPI: true,
            stream: true,
        },
    },
    {
        // 外部文件同样要能被编辑器画布读取，权限与 pxasset 保持一致。
        scheme: 'pxfile',
        privileges: {
            standard: true,
            secure: true,
            supportFetchAPI: true,
            stream: true,
            corsEnabled: true,
        },
    },
])

const rendererRoot = resolve(__dirname, '../renderer')
const rendererUrl = process.env['ELECTRON_RENDERER_URL']
const isDevMode = Boolean(rendererUrl) || !app.isPackaged
const isMac = process.platform === 'darwin'
const startedAt = Date.now()
const smokeMode = process.env['PX_SMOKE'] === '1'

/**
 * 从起始目录向上查找仓库根目录（以 `bun.lock` 为标记）。
 *
 * @param start 起始目录
 * @returns 仓库根目录；未找到时返回起始目录
 */
function findRepoRoot(start: string): string {
    let current = start
    for (let depth = 0; depth < 6; depth += 1) {
        if (existsSync(join(current, 'bun.lock'))) {
            return current
        }
        const parent = resolve(current, '..')
        if (parent === current) {
            break
        }
        current = parent
    }
    return start
}

/**
 * 解析开发模式的仓库根目录。
 *
 * @returns 仓库根目录；正式版返回 null
 */
function resolveDevRepoRoot(): string | null {
    return isDevMode ? findRepoRoot(app.getAppPath()) : null
}

// Electron 数据目录固定为系统 AppData 下的 XEonSKY 目录，用户不可修改。
// 开发版使用独立目录名，Chromium 会话与正式版互不干扰。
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

/** 凭据密钥解密失败的提示是否已输出，避免每次启动刷屏。 */
let credentialKeyWarningShown = false

/**
 * 归档无法解密的凭据密钥文件。
 *
 * 改名保留现场便于排查；改名失败（文件被占用或权限不足）时直接删除，
 * 否则残留的坏密钥会让下次启动继续解密失败。
 *
 * @param path 密钥文件路径
 * @returns 无
 */
function archiveUnreadableCredentialKey(path: string): void {
    const stamp = new Date().toISOString().replaceAll(':', '-')
    try {
        renameSync(path, `${path}.unreadable-${stamp}`)
    } catch {
        try {
            rmSync(path, { force: true })
        } catch {
            // 归档与删除都失败时保留原文件，下次启动仍会尝试自愈。
        }
    }
}

/**
 * 读取或创建 Pixiv 凭据加密密钥。
 *
 * 密钥本身由 Electron `safeStorage` 用当前系统账户保护后落盘，
 * 引擎进程只通过环境变量拿到解密后的 32 字节，用于 AES-256-GCM 加密 `pixiv.json`。
 * 系统不支持安全存储时返回 null，此时引擎会退回明文并保持 0600 权限。
 *
 * 密钥来自其它设备或其它系统账户时无法解密：此时归档旧密钥并重新生成，
 * 引擎会把解不开的 `pixiv.json` 当作未登录处理，用户重新登录即可恢复。
 *
 * @param dataDir 引擎数据目录
 * @returns base64 编码的 32 字节密钥，或 null（仅系统不支持安全存储时）
 */
async function resolveCredentialKey(dataDir: string): Promise<string | null> {
    if (!(await safeStorage.isAsyncEncryptionAvailable())) {
        mainLogger.warn(
            '[security] OS secure storage unavailable; Pixiv tokens will be stored in plaintext',
        )
        return null
    }
    const path = join(dataDir, 'credentials.key')
    try {
        if (existsSync(path)) {
            const decrypted = await safeStorage.decryptStringAsync(readFileSync(path))
            if (decrypted.shouldReEncrypt) {
                writeFileSync(path, await safeStorage.encryptStringAsync(decrypted.result), {
                    mode: 0o600,
                })
            }
            return decrypted.result
        }
        const key = randomBytes(32).toString('base64')
        mkdirSync(dataDir, { recursive: true })
        writeFileSync(path, await safeStorage.encryptStringAsync(key), { mode: 0o600 })
        return key
    } catch (error) {
        // 自愈：归档不可读密钥并换一把新密钥，避免每次启动重复解密失败。
        archiveUnreadableCredentialKey(path)
        const key = randomBytes(32).toString('base64')
        try {
            mkdirSync(dataDir, { recursive: true })
            writeFileSync(path, await safeStorage.encryptStringAsync(key), { mode: 0o600 })
        } catch (writeError) {
            if (!credentialKeyWarningShown) {
                credentialKeyWarningShown = true
                mainLogger.warn(
                    '[security] Credential key cannot be decrypted or rebuilt:',
                    writeError,
                )
            }
            return null
        }
        if (!credentialKeyWarningShown) {
            credentialKeyWarningShown = true
            mainLogger.warn(
                '[security] 凭据密钥无法解密（可能来自其它设备或账户），已重新生成，Pixiv 需要重新登录。原因：',
                error,
            )
        }
        return key
    }
}

/**
 * Electron 数据目录：Chromium 会话与配置文件所在位置，用户不可修改。
 *
 * @returns userData 绝对路径
 */
function resolveConfigDir(): string {
    return app.getPath('userData')
}

/**
 * 解析引擎数据目录。
 *
 * 用户迁移过数据目录时以 `config.json` 的 `dataDir` 指针为准；
 * 指针缺失时优先使用非空的新默认目录（`<文档>/XEonSKY/Picture X`），
 * 否则原地接管旧版 `<文档>/XEonSKY/Picture` 等旧目录，并把指针写过去。
 * 开发版固定使用 `<repo>/.dev/data`，不参与旧目录探测。
 *
 * @returns 数据目录绝对路径
 */
function resolveEngineDataDir(): string {
    const userDataDir = app.getPath('userData')
    const documentsDir = app.getPath('documents')
    const devRepoRoot = resolveDevRepoRoot()
    const defaultDir = defaultEngineDataDir(documentsDir, devRepoRoot)
    const legacyDirs = devRepoRoot === null ? legacyEngineDataDirs(documentsDir, userDataDir) : []
    const resolution = resolveEngineDataLocation(userDataDir, defaultDir, legacyDirs)
    if (resolution.source === 'legacy') {
        if (resolution.persisted) {
            mainLogger.warn(
                `[data] 检测到旧版数据目录，已原地接管并写入数据目录指针：${resolution.dir}`,
            )
        } else {
            mainLogger.warn(
                `[data] 检测到旧版数据目录，配置不可写，本次运行直接使用：${resolution.dir}`,
            )
        }
    }
    return resolution.dir
}

/** 启动阶段需要读取的设置子集。 */
interface StartupSettings {
    /** 是否启用 GPU 渲染。 */
    readonly hardwareAcceleration: boolean
    /** 是否跟随系统显示缩放。 */
    readonly followSystemScale: boolean
    /** 代理配置 */
    readonly network: NetworkSettings
    /** 启动与窗口行为 */
    readonly window: WindowBehaviorSettings
    /** 独立查看器是否启用文件关联 */
    readonly standaloneViewerEnabled: boolean
    /** 界面语言：菜单与托盘据此选文案 */
    readonly language: string
}

/**
 * 读取启动阶段设置；文件缺失或损坏时使用默认值。
 *
 * @returns 启动阶段设置
 */
function readStartupSettings(): StartupSettings {
    // 启动最早的配置读取就可能告警；先把 runtime 日志接到主进程日志实现。
    setRuntimeLogger(mainLogger)
    const store = createConfigStore({ filePath: appConfigPath(resolveConfigDir()) })
    const modules = store.get('network.proxyModules')
    return {
        hardwareAcceleration: store.get('window.hardwareAcceleration'),
        followSystemScale: store.get('window.followSystemScale'),
        network: {
            proxyMode: store.get('network.proxyMode'),
            proxyProtocol: store.get('network.proxyProtocol'),
            proxyHost: store.get('network.proxyHost'),
            proxyPort: store.get('network.proxyPort'),
            proxyScope: store.get('network.proxyScope'),
            proxyModules: {
                models: modules.models !== false,
                pixiv: modules.pixiv !== false,
                ai: modules.ai !== false,
                updates: modules.updates !== false,
            },
        },
        window: {
            closeToTray: store.get('window.closeToTray'),
            launchAtLogin: store.get('window.launchAtLogin'),
            startMinimized: store.get('window.startMinimized'),
        },
        standaloneViewerEnabled: store.get('viewer.enabled'),
        language: store.get('appearance.language'),
    }
}

const startupSettings = readStartupSettings()
setMenuLanguage(startupSettings.language)
// 日志目录随数据目录确定：之后的控制台输出同时落盘，早于此时的行会补写。
configureMainLogger(join(resolveEngineDataDir(), 'logs'))
/** 主进程 Cordis 插件宿主：窗口、协议、更新等能力后续以插件形式装载。 */
const pluginHost = createPluginHost({
    config: getConfigStore(appConfigPath(resolveConfigDir())),
    logger: mainLogger,
})

// 关闭硬件加速必须在 app ready 之前执行，因此只能读取持久化设置决定。
if (!startupSettings.hardwareAcceleration) {
    app.disableHardwareAcceleration()
}

// Windows 任务栏与通知按 AppUserModelID 归组：打包版由安装器注册，开发版没有安装器，
// 若不显式设置就会沿用 electron.exe 的默认图标（窗口 icon 选项对任务栏归组不生效）。
// 取值与 electron-builder.yml 的 appId 保持一致，使开发版与安装版图标与通知归属统一。
if (process.platform === 'win32') {
    app.setAppUserModelId('com.xeonsky.picturex')
}

/** 当前是否跟随系统显示缩放，运行期可被设置页即时更新。 */
let followSystemScale = startupSettings.followSystemScale

/** 当前是否把关闭动作转为隐藏到托盘。 */
let closeToTray = startupSettings.window.closeToTray

/** 是否在启动完成后保持主窗口隐藏。 */
const startMinimized = startupSettings.window.startMinimized

let engineReadyAt = 0
let windowCreatedAt = 0

let mainWindow: BrowserWindow | null = null
let tray: Tray | null = null

/**
 * 独立查看器窗口控制器。
 *
 * 窗口注册表、翻页与端口投递都在插件包内，宿主只注入窗口与引擎能力。
 */
const viewerController = createViewerController({
    mediaSecret,
    rendererUrl: rendererUrl ?? null,
    isMac,
    resolveAppIconPath,
    readBounds: () => readWindowBounds(windowBoundsFile(), 'viewer'),
    rememberBounds: (window) => rememberWindowBounds(window, 'viewer'),
    ensureWindowVisible,
    applyWindowScale: (window) => applyWindowScale(window),
    hardenWebContents,
    watchDiagnostics: watchViewerDiagnostics,
    getEngineState: () => engineState,
    isMainWindow: (window) => window === mainWindow,
    isTrustedSender,
    deliverEnginePortTo,
})
let engineProcess: UtilityProcess | null = null
/** 媒体协议句柄；引擎就绪后挂载独立控制通道。 */
let mediaProtocol: MediaProtocolHandle | null = null
let engineState: EngineConnectionState = 'connecting'
let engineRestartAttempt = 0
/** 连续重启上限：超过后停止自动重启，避免坏数据或缺失运行库导致无限崩溃循环。 */
const maxEngineRestartAttempt = 5
/**
 * 引擎稳定运行窗口：连续运行超过这个时间才算「启动成功」，崩溃计数才清零。
 *
 * 只按 ready 事件清零会让「启动成功→数秒后崩溃」的循环永远触发不了熔断。
 */
const engineStableWindowMs = 60_000
let rendererReady = false
/** 渲染层是否已请求引擎端口；引擎未就绪时保留，就绪后交付。 */
let enginePortRequested = false
let quitting = false
/** 退出清理是否已开始执行，避免重复进入。 */
let shutdownTask: Promise<void> | null = null
/** 退出清理是否已完成；完成后才允许真正退出。 */
let shutdownFinished = false
/** 开发者模式是否启用，控制 F12 与 DevTools。 */
let developerMode = false
/** 期望的本地调试 API 端口；null 表示关闭。 */
let developerApiPort: number | null = null
/** 命令行强制覆盖的开发者选项，优先于设置的同步值。 */
let forcedDeveloperSettings: Partial<DeveloperSettings> = {}

/**
 * 更新并广播引擎连接状态。
 * @param state 新状态
 * @returns 无
 */
function setEngineState(state: EngineConnectionState): void {
    engineState = state
    // 每个窗口都要知道引擎状态：查看器窗口靠这个状态触发自己的端口握手，
    // 只发给主窗口会让独立窗口永远停在 connecting，所有引擎请求必然超时。
    for (const window of BrowserWindow.getAllWindows()) {
        if (!window.isDestroyed()) {
            window.webContents.send(enginePortChannels.state, state)
        }
    }
}

/**
 * 释放当前端口的交付请求；引擎退出或窗口销毁后旧端口不再有响应。
 *
 * @returns 无
 */
function releaseEnginePort(): void {
    enginePortRequested = false
}

/**
 * 按渲染层请求新建并交付引擎端口。
 *
 * 每次页面加载都是新的渲染上下文，旧 MessagePort 已随页面销毁，
 * 因此必须重新握手；条件不满足时保留请求，等引擎就绪或窗口加载完成后再交付。
 *
 * @returns 无
 */
function deliverEnginePort(): void {
    const window = mainWindow
    const child = engineProcess
    const snapshot = {
        engineState,
        requested: enginePortRequested,
        hasWindow: Boolean(window && !window.isDestroyed()),
    }
    if (!shouldDeliverEnginePort(snapshot) || !window || !child) {
        return
    }
    enginePortRequested = false
    deliverEnginePortTo(window.webContents)
    viewerController.flushPorts()
}

/**
 * 给某个 webContents 单独开一条引擎端口。
 *
 * 每个渲染上下文各自持有一条 MessagePort：主窗口与每个查看器窗口互不影响，
 * 引擎侧是同一个进程、多个 transport，因此数据仍然只有一份。
 *
 * @param contents 目标 webContents
 * @returns 无
 */
function deliverEnginePortTo(contents: Electron.WebContents): void {
    const child = engineProcess
    if (!child || contents.isDestroyed()) {
        return
    }
    const channel = new MessageChannelMain()
    child.postMessage({ kind: 'port' }, [channel.port2])
    contents.postMessage(enginePortChannels.deliver, null, [channel.port1])
}

/**
 * 处理渲染层发起的端口握手请求。
 *
 * 只接受主窗口发出的请求，避免其他 webContents 抢占引擎端口。
 *
 * @param event IPC 事件
 * @returns 无
 */
function handleEnginePortRequest(event: Electron.IpcMainEvent): void {
    const frame = event.senderFrame
    if (!frame || frame !== event.sender.mainFrame || !isTrustedFrameUrl(frame.url)) {
        return
    }
    if (event.sender === mainWindow?.webContents) {
        enginePortRequested = true
        deliverEnginePort()
        return
    }
    // 查看器窗口同样需要直连引擎（关联外部文件、标签、收藏都走引擎路由），
    // 每个窗口各拿一条独立端口；引擎未就绪时排队，就绪后补发。
    const sender = BrowserWindow.fromWebContents(event.sender)
    if (!sender || !viewerController.hasWindow(sender.id)) {
        return
    }
    if (engineState === 'ready') {
        deliverEnginePortTo(event.sender)
        return
    }
    viewerController.queuePort(sender.id)
}

/**
 * 启动引擎 utilityProcess，并在就绪握手后建立直连通道。
 * @param dataDir 显式数据目录，缺省按数据目录指针解析
 * @returns 无
 */
/** 首帧就绪信号：窗口 ready-to-show 后兑现，供引擎启动等待。 */
let resolveWindowReady: () => void = () => {}
const windowReady = new Promise<void>((resolve) => {
    resolveWindowReady = resolve
})

async function startEngine(dataDir: string = resolveEngineDataDir()): Promise<void> {
    const credentialKey = await resolveCredentialKey(dataDir)
    const child = utilityProcess.fork(join(__dirname, 'engine.js'), [], {
        env: {
            ...process.env,
            PX_DATA_DIR: dataDir,
            PX_CONFIG_DIR: resolveConfigDir(),
            // 引擎的系统信息与关于页读取该版本号，必须与 application 版本完全一致。
            PX_APP_VERSION: app.getVersion(),
            PX_MEDIA_SECRET: mediaSecret,
            // 打包版把环境标记为 production：引擎据此关闭逐条响应契约校验，省掉每页几百条的 Zod 解析。
            ...(app.isPackaged ? { NODE_ENV: 'production' } : {}),
            ...(credentialKey ? { PX_CREDENTIAL_KEY: credentialKey } : {}),
        } as Record<string, string>,
        stdio: 'pipe',
    })
    engineProcess = child
    child.stdout?.on('data', (chunk: Buffer) => {
        process.stdout.write(`[engine] ${chunk.toString()}`)
    })
    child.stderr?.on('data', (chunk: Buffer) => {
        process.stderr.write(`[engine] ${chunk.toString()}`)
    })

    child.on('message', (message: { kind?: string }) => {
        if (message.kind !== 'ready') {
            return
        }
        // 就绪不代表成功：只有稳定运行超过窗口才清零崩溃计数，否则继续累加。
        engineReadyAt = Date.now()
        setEngineState('ready')
        // 媒体协议使用独立控制通道，不占用渲染层直连端口。
        mediaProtocol?.attachEngine(child)
        // 渲染层可能先于引擎就绪发出请求，就绪后补交付。
        deliverEnginePort()
        viewerController.flushPorts()
    })

    child.on('exit', (code) => {
        engineProcess = null
        mediaProtocol?.detachEngine()
        releaseEnginePort()
        if (quitting) {
            return
        }
        mainLogger.warn(`[engine] utilityProcess exited code=${String(code ?? 'null')}`)
        // 只记一次：退出后 ready 时间戳失效，下一次崩溃不再误判为「稳定过」。
        const exitedAt = Date.now()
        const ranStably = engineReadyAt > 0 && exitedAt - engineReadyAt >= engineStableWindowMs
        engineReadyAt = 0
        // 稳定运行过就重新计数，短命崩溃继续累加，直到触发熔断。
        if (ranStably) {
            engineRestartAttempt = 0
        }
        engineRestartAttempt += 1
        if (engineRestartAttempt > maxEngineRestartAttempt) {
            // 连续启动失败通常意味着数据损坏或运行库缺失，继续重启只会刷屏并拖慢整机。
            mainLogger.error(
                `[engine] 连续启动失败 ${String(engineRestartAttempt)} 次，已停止自动重启，请查看日志后重启应用`,
            )
            setEngineState('unavailable')
            return
        }
        setEngineState('restarting')
        const delay = Math.min(500 * engineRestartAttempt, 5000)
        setTimeout(() => {
            if (!quitting) {
                void startEngine()
            }
        }, delay)
    })
}

/**
 * 关闭引擎进程：先请求优雅退出，超时后再兜底强杀。
 *
 * 引擎收到 shutdown 后自行停止任务、关闭数据库并退出；
 * 3 秒内未退出才强杀，避免退出卡死。
 *
 * @returns 无
 */
async function shutdownEngine(): Promise<void> {
    const child = engineProcess
    if (!child) {
        return
    }
    await new Promise<void>((resolveShutdown) => {
        const timer = setTimeout(() => {
            resolveShutdown()
        }, 3000)
        child.once('exit', () => {
            clearTimeout(timer)
            resolveShutdown()
        })
        try {
            child.postMessage({ kind: 'shutdown' })
        } catch {
            clearTimeout(timer)
            resolveShutdown()
        }
    })
    engineProcess?.kill()
    engineProcess = null
}

/**
 * 执行退出清理：停止调试服务与更新轮询，再关闭引擎，最后真正退出。
 *
 * @returns 无
 */
async function performShutdown(): Promise<void> {
    try {
        await stopDebugApi()
    } catch {
        // 调试服务关闭失败不应阻断退出
    }
    stopAutoUpdates()
    await shutdownEngine()
    shutdownFinished = true
    app.quit()
}

/**
 * 校验页面 URL 是否属于受信任的渲染入口。
 *
 * @param url 页面 URL
 * @returns 是否允许处理
 */
function isTrustedFrameUrl(url: string): boolean {
    if (rendererUrl) {
        return isSameAppUrl(url, rendererUrl)
    }
    return isSameAppUrl(url, 'app://shell')
}

/**
 * 校验 IPC 是否来自受信任的主框架。
 * @param event IPC 事件
 * @returns 是否允许处理
 */
function isTrustedSender(event: Electron.IpcMainInvokeEvent): boolean {
    const frame = event.senderFrame
    // 只信任主框架：同源子 frame 也不得调用主进程能力。
    if (!frame || frame !== event.sender.mainFrame) {
        return false
    }
    return isTrustedFrameUrl(frame.url)
}

/**
 * 获取发送方对应的窗口。
 * @param event IPC 事件
 * @returns 窗口或 null
 */
function windowFrom(event: Electron.IpcMainInvokeEvent): BrowserWindow | null {
    return isTrustedSender(event) ? BrowserWindow.fromWebContents(event.sender) : null
}

/**
 * 按期望端口启动或停止本地调试 API。
 *
 * @returns 无
 */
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
        getWindow: () => mainWindow,
        getViewerWindow: () => viewerController.lastWindow(),
        // 开发者模式开放脚本与 DOM 读取，省去反复截图；打包版仍由 PX_ALLOW_EVAL 单独控制。
        allowScripts: () => developerMode || process.env['PX_ALLOW_EVAL'] === '1',
    })
    if (!status) {
        developerApiPort = null
    }
}

/**
 * 应用开发者选项：切换 F12 支持并同步调试 API。
 *
 * @param settings 开发者选项
 * @returns 无
 */
function applyDeveloperSettings(settings: DeveloperSettings): void {
    developerMode = settings.developerMode
    developerApiPort = settings.debugApiPort
    void syncDebugApi()
}

/**
 * 冒烟模式：等待引擎就绪后请求相册，输出启动与请求耗时后退出。
 * @returns 无
 */
async function runSmoke(): Promise<void> {
    const deadline = Date.now() + 10_000
    while (engineState !== 'ready' && Date.now() < deadline) {
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 25))
    }
    const pageReadyAt = Date.now()
    let request: unknown
    try {
        request = await mainWindow?.webContents.executeJavaScript(`
            (async () => {
                const started = performance.now()
                let response = null
                for (let attempt = 0; attempt < 40; attempt += 1) {
                    response = await Promise.race([
                        window.picturex.engine.invoke({
                            id: 'smoke-' + attempt,
                            method: 'GET',
                            path: '/albums',
                            params: {},
                            query: { limit: '60' },
                            body: undefined,
                        }),
                        new Promise((resolveRace) => {
                            setTimeout(() => {
                                resolveRace({
                                    ok: false,
                                    error: { code: 'TIMEOUT', message: 'timeout' },
                                })
                            }, 400)
                        }),
                    ])
                    if (response.ok || response.error.code !== 'UNAVAILABLE') {
                        break
                    }
                    await new Promise((resolveDelay) => setTimeout(resolveDelay, 25))
                }
                return {
                    ok: response !== null && response.ok,
                    latencyMs: Number((performance.now() - started).toFixed(2)),
                    items: response !== null && response.ok ? response.data.items.length : -1,
                }
            })()
        `)
    } catch (error) {
        request = { ok: false, message: error instanceof Error ? error.message : String(error) }
    }
    const summary = {
        windowMs: windowCreatedAt - startedAt,
        engineReadyMs: engineReadyAt - startedAt,
        pageReadyMs: pageReadyAt - startedAt,
        totalMs: Date.now() - startedAt,
        request,
    }
    const outputPath = process.env['PX_SMOKE_OUT']
    if (outputPath) {
        writeFileSync(outputPath, `${JSON.stringify(summary, null, 4)}\n`)
    }
    mainLogger.info(`[p1] ${JSON.stringify(summary)}`)
    setTimeout(() => {
        app.exit(0)
    }, 100)
}

/**
 * 按“跟随系统缩放”设置调整窗口缩放。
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
 * 判断当前系统能否绘制窗口材质（Windows 亚克力 / macOS vibrancy）。
 *
 * Windows 只有 11 22H2（build 22621）及以上支持 `backgroundMaterial`，
 * 低版本上强行透明会得到一张没有模糊的透底窗口，因此按版本回落为不透明。
 *
 * @returns 支持返回 true
 */
function supportsWindowMaterial(): boolean {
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
function windowStateOf(window: BrowserWindow): PictureXWindowState {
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
function broadcastWindowState(window: BrowserWindow): void {
    if (window.isDestroyed()) {
        return
    }
    const state = windowStateOf(window)
    window.webContents.send('window:state-changed', state)
    window.webContents.send('window:maximized-changed', state.maximized)
}

/**
 * 按高级视觉开关切换窗口材质与底色。
 *
 * 开启时窗口底色全透明，由系统材质提供毛玻璃背景，页面自身不再铺底色；
 * 关闭时回落为不透明底色，保证没有材质支持时文字仍然可读。
 *
 * @param window 目标窗口
 * @param advancedVisuals 是否启用高级视觉
 * @returns 无
 */
function applyWindowMaterial(window: BrowserWindow, advancedVisuals: boolean): void {
    if (window.isDestroyed() || !supportsWindowMaterial()) {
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
 * 判断导航目标是否属于应用自身。
 *
 * 允许内置 shell 地址与开发服务器；其余一律拦截，避免渲染层被导航到外部页面后
 * 仍携带 preload 暴露的桥接能力。
 *
 * @param url 目标地址
 * @returns 是否允许导航
 */
function isAllowedNavigation(url: string): boolean {
    return (
        isSameAppUrl(url, 'app://shell') || Boolean(rendererUrl && isSameAppUrl(url, rendererUrl))
    )
}

/**
 * 收紧 webContents 的导航与新窗口能力。
 *
 * 统一关闭 `window.open`、跨源导航与 webview 挂载，是渲染层出现注入点时的第二道闸。
 *
 * @param contents 目标 webContents
 * @returns 无
 */
function hardenWebContents(contents: WebContents): void {
    contents.setWindowOpenHandler(() => ({ action: 'deny' }))
    contents.on('will-navigate', (event, url) => {
        if (!isAllowedNavigation(url)) {
            event.preventDefault()
        }
    })
    contents.on('will-redirect', (event, url) => {
        if (!isAllowedNavigation(url)) {
            event.preventDefault()
        }
    })
    contents.on('will-attach-webview', (event) => {
        event.preventDefault()
    })
}

/**
 * 开发期把查看器窗口的加载失败与控制台输出转发到主进程终端。
 *
 * 独立窗口没有调试 API 入口，白屏时只能靠这层转发定位原因；打包版不挂载。
 *
 * @param target 目标窗口
 * @returns 无
 */
function watchViewerDiagnostics(target: BrowserWindow): void {
    if (app.isPackaged) {
        return
    }
    target.webContents.on('console-message', (event) => {
        const detail = event as unknown as { level?: string; message?: string }
        mainLogger.info('[viewer:console]', {
            level: detail.level ?? '',
            message: detail.message ?? String(event),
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
 * 创建无边框主窗口。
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
        backgroundColor: supportsWindowMaterial()
            ? '#00000000'
            : nativeTheme.shouldUseDarkColors
              ? '#0b0d12'
              : '#ffffff',
        ...(supportsWindowMaterial() && !isMac ? { backgroundMaterial: 'acrylic' as const } : {}),
        ...(supportsWindowMaterial() && isMac ? { vibrancy: 'under-window' as const } : {}),
        webPreferences: {
            preload: join(__dirname, '../preload/index.js'),
            contextIsolation: true,
            sandbox: true,
            nodeIntegration: false,
            spellcheck: false,
        },
    })

    mainWindow.once('ready-to-show', () => {
        if (!smokeMode && !startMinimized) {
            mainWindow?.show()
        }
        // 首帧已就绪：放行引擎启动与首次数据同步。
        resolveWindowReady()
    })
    // 首帧前先按保存的位置摆好，避免用户看到窗口先出现在默认位置再跳。
    ensureWindowVisible(mainWindow)
    mainWindow.on('close', () => {
        rememberWindowBounds(mainWindow, 'main')
    })
    hardenWebContents(mainWindow.webContents)
    mainWindow.webContents.on('did-finish-load', () => {
        rendererReady = true
        const window = mainWindow
        if (window) {
            applyWindowScale(window)
        }
        mainWindow?.webContents.send(enginePortChannels.state, engineState)
        if (smokeMode) {
            void runSmoke()
        }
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
        if (!developerMode || input.type !== 'keyDown') {
            return
        }
        const key = input.key.toLowerCase()
        if (input.key === 'F12' || (input.control && input.shift && key === 'i')) {
            event.preventDefault()
            mainWindow?.webContents.toggleDevTools()
        }
    })

    mainWindow.on('close', (event) => {
        if (closeToTray && !quitting) {
            event.preventDefault()
            mainWindow?.hide()
        }
    })

    mainWindow.on('closed', () => {
        mainWindow = null
        // 关窗后渲染上下文销毁，旧端口失效；再次打开窗口需重新握手。
        releaseEnginePort()
    })

    if (rendererUrl) {
        void mainWindow.loadURL(rendererUrl)
    } else {
        void mainWindow.loadURL('app://shell')
    }
}

/**
 * 解析图标文件路径。
 *
 * 打包后优先查 `process.resourcesPath`（extraResources 复制到 resources 根目录），
 * 开发态沿用应用目录与构建输出目录的候选，兼容 electron-vite 的两种布局。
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
 * Windows 使用多尺寸 ICO，其它平台使用 PNG。
 *
 * @returns 图标绝对路径
 */
function resolveAppIconPath(): string {
    return resolveIconPath(process.platform === 'win32' ? 'icon.ico' : 'icon.png')
}

/**
 * 聚焦或重建主窗口。
 *
 * @returns 无
 */
function focusMainWindow(): void {
    if (!mainWindow) {
        createWindow()
        return
    }
    if (mainWindow.isMinimized()) {
        mainWindow.restore()
    }
    mainWindow.show()
    mainWindow.focus()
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
 * 最大化、全屏与最小化状态下记录的是"非正常"尺寸，跳过，
 * 下次仍按用户上次手动调整的大小打开。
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
    if (x !== bounds.x || y !== bounds.y || width !== bounds.width || height !== bounds.height) {
        window.setBounds({ x, y, width, height })
    }
}

/**
 * 打开主窗口并切换到指定视图。
 *
 * @param view 视图键
 * @returns 无
 */
function navigateTo(view: string): void {
    focusMainWindow()
    const send = (): void => {
        mainWindow?.webContents.send('app:navigate', view)
    }
    if (rendererReady) {
        send()
    } else {
        mainWindow?.webContents.once('did-finish-load', send)
    }
}

/**
 * 显示关于对话框。
 *
 * @returns 无
 */
function showAbout(): void {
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
}

/**
 * 创建托盘图标。
 *
 * 按平台选择合适的小尺寸：Windows 用 32×32 PNG 或多尺寸 ICO，
 * macOS 用 16×16 PNG（彩色图标，不设置 template），Linux 缩放到 24×24。
 * 大尺寸 icon.png 只作为最后回退，并且同样缩放到托盘尺寸。
 *
 * @returns 原生图像
 */
function createTrayIcon(): Electron.NativeImage {
    const plan = trayIconPlan(process.platform)
    for (const relative of plan.candidates) {
        const image = nativeImage.createFromPath(resolveIconPath(relative))
        if (!image.isEmpty()) {
            return plan.size ? image.resize(plan.size) : image
        }
    }
    mainLogger.warn('[tray] No usable tray icon found; falling back to a solid placeholder')
    const size = plan.fallbackSize
    const buffer = Buffer.alloc(size * size * 4)
    for (let index = 0; index < size * size; index += 1) {
        buffer[index * 4] = 0xf7
        buffer[index * 4 + 1] = 0x59
        buffer[index * 4 + 2] = 0x0a
        buffer[index * 4 + 3] = 0xff
    }
    return nativeImage.createFromBitmap(buffer, { width: size, height: size })
}

/**
 * 创建系统托盘与右键菜单。
 *
 * @returns 无
 */
function createTray(): void {
    if (tray) {
        return
    }
    tray = new Tray(createTrayIcon())
    tray.setToolTip('PictureX')
    tray.setContextMenu(
        Menu.buildFromTemplate([
            { label: menuText('tray.open'), click: () => focusMainWindow() },
            { type: 'separator' },
            { label: menuText('tray.albums'), click: () => navigateTo('albums') },
            { label: menuText('tray.tasks'), click: () => navigateTo('tasks') },
            { label: menuText('tray.settings'), click: () => navigateTo('settings') },
            { type: 'separator' },
            { label: menuText('tray.about'), click: () => showAbout() },
            { type: 'separator' },
            {
                label: menuText('tray.quit'),
                click: () => {
                    quitting = true
                    app.quit()
                },
            },
        ]),
    )
    tray.on('click', () => focusMainWindow())
    tray.on('double-click', () => focusMainWindow())
}

/**
 * 构建应用菜单。
 *
 * @returns 无
 */
function createApplicationMenu(): void {
    const template: Electron.MenuItemConstructorOptions[] = [
        ...(isMac
            ? [
                  {
                      label: app.name,
                      submenu: [
                          { role: 'about' as const },
                          { type: 'separator' as const },
                          { role: 'hide' as const },
                          { role: 'quit' as const },
                      ],
                  },
              ]
            : []),
        {
            label: menuText('menu.file'),
            submenu: [
                { role: 'close', label: menuText('menu.close') },
                ...(isMac ? [] : [{ role: 'quit' as const, label: menuText('menu.quit') }]),
            ],
        },
        {
            label: menuText('menu.edit'),
            submenu: [
                { role: 'undo', label: menuText('menu.undo') },
                { role: 'redo', label: menuText('menu.redo') },
                { type: 'separator' },
                { role: 'cut', label: menuText('menu.cut') },
                { role: 'copy', label: menuText('menu.copy') },
                { role: 'paste', label: menuText('menu.paste') },
                { role: 'selectAll', label: menuText('menu.selectAll') },
            ],
        },
        {
            label: menuText('menu.view'),
            submenu: [
                ...(app.isPackaged
                    ? []
                    : [{ role: 'reload' as const, label: menuText('menu.reload') }]),
                { role: 'togglefullscreen', label: menuText('menu.fullscreen') },
                { type: 'separator' },
                { role: 'resetZoom', label: menuText('menu.actualSize') },
                { role: 'zoomIn', label: menuText('menu.zoomIn') },
                { role: 'zoomOut', label: menuText('menu.zoomOut') },
            ],
        },
        {
            label: menuText('menu.help'),
            submenu: [
                {
                    label: menuText('menu.about'),
                    click: () => showAbout(),
                },
            ],
        },
    ]
    Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

/**
 * 切换主进程文案语言并重建菜单与托盘。
 *
 * 渲染层保存设置后调用：菜单由主进程渲染，不重建的话英文界面仍会看到中文菜单。
 *
 * @param language 配置里的语言值
 * @returns 无
 */
export function applyMenuLanguage(language: string): void {
    if (!setMenuLanguage(language)) {
        return
    }
    createApplicationMenu()
    if (tray) {
        tray.destroy()
        tray = null
        createTray()
    }
}

/**
 * 注册媒体文件关联。
 *
 * @returns 无
 */
function registerFileAssociation(): void {
    if (process.defaultApp && process.argv.length >= 2) {
        app.setAsDefaultProtocolClient('picturex', process.execPath, [
            resolve(process.argv[1] ?? ''),
        ])
        return
    }
    app.setAsDefaultProtocolClient('picturex')
}

/** 主进程 IPC 注册共享的实时依赖；可变状态通过 getter 读取，不复制。 */
const ipcContext: MainIpcContext = {
    get engineState() {
        return engineState
    },
    mediaSecret,
    get mediaProtocol() {
        return mediaProtocol
    },
    get mainWindow() {
        return mainWindow
    },
    isTrustedSender,
    windowFrom,
    windowStateOf,
    handleEnginePortRequest,
    setFollowSystemScale: (value) => {
        followSystemScale = value
    },
    setCloseToTray: (value) => {
        closeToTray = value
    },
    applyMenuLanguage: (language) => applyMenuLanguage(language),
    isViewerWindow: (windowId) => viewerController.hasWindow(windowId),
    applyWindowScale,
    applyWindowMaterial,
    getForcedDeveloperSettings: () => forcedDeveloperSettings,
    applyDeveloperSettings,
    resolveEngineDataDir,
    shutdownEngine,
    startEngine,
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
            focusMainWindow()
            return
        }
        // 单实例只做参数转发：argv 里的媒体路径全部打开，没有再聚焦主窗口。
        const paths = parseMediaPaths(argv)
        if (paths.length > 0) {
            if (!viewerController.openFromSystem(paths)) {
                focusMainWindow()
            }
            return
        }
        focusMainWindow()
    })

    app.on('open-file', (event, filePath) => {
        event.preventDefault()
        if (!viewerController.openFromSystem([filePath])) {
            focusMainWindow()
        }
    })

    // macOS 通过 open-url 交付自定义协议回调。
    app.on('open-url', (event, url) => {
        if (handlePixivProtocol(url)) {
            event.preventDefault()
        }
    })

    void app.whenReady().then(async () => {
        await pluginHost.start()
        await pluginHost.use(
            createMainPlugin({
                id: 'security',
                name: '安全策略',
                description: '权限拒绝与 webContents 加固',
                setup: () => {
                    // 应用不需要摄像头、麦克风、位置等任何系统权限，统一拒绝以缩小攻击面。
                    session.defaultSession.setPermissionRequestHandler(
                        (_contents, _permission, callback) => {
                            callback(false)
                        },
                    )
                    session.defaultSession.setPermissionCheckHandler(() => false)
                    // 兜底：任何新建 webContents（含未来新增窗口）都套用导航与新窗口限制。
                    app.on('web-contents-created', (_event, contents) => {
                        hardenWebContents(contents)
                    })
                },
            }),
        )
        await pluginHost.use(
            createMainPlugin({
                id: 'protocols',
                name: '自定义协议',
                description: 'app / pxasset / pxfile / pixiv 协议',
                setup: () => {
                    registerPixivAuthProtocol()
                    registerAppProtocol(rendererRoot, () => join(resolveEngineDataDir(), 'plugins'))
                    mediaProtocol = registerMediaProtocol({ mediaSecret, resolveEngineDataDir })
                    registerCacheProtocol(mediaSecret, resolveEngineDataDir)
                    registerFileProtocol(mediaSecret)
                },
            }),
        )
        await pluginHost.use(
            createMainPlugin({
                id: 'ipc',
                name: '主进程 IPC',
                description: '窗口、更新、引擎、设置与查看器 IPC',
                setup: () => {
                    registerWindowIpc(ipcContext)
                    registerUpdatesIpc(ipcContext)
                    registerEngineStateIpc(ipcContext)
                    registerAppIpc(ipcContext)
                    registerDebugIpc(ipcContext)
                    registerDataIpc(ipcContext)
                    registerDialogIpc(ipcContext)
                    registerPixivIpc(ipcContext)
                },
            }),
        )
        await pluginHost.use(
            createMainPlugin({
                id: 'window',
                name: '主窗口',
                setup: () => createWindow(),
            }),
        )

        // 窗口已经创建：剩余组件放到后台装载，首帧不再等待菜单、托盘与更新。
        void (async () => {
            await pluginHost.use(
                createMainPlugin({
                    id: 'menu',
                    name: '应用菜单',
                    setup: () => createApplicationMenu(),
                }),
            )
            await pluginHost.use(
                createMainPlugin({
                    id: 'file-association',
                    name: '文件关联',
                    setup: () => registerFileAssociation(),
                }),
            )
            await pluginHost.use(
                createViewerPlugin({ controller: viewerController, isTrustedSender }),
            )
            await pluginHost.use(
                createMainPlugin({
                    id: 'network',
                    name: '网络代理',
                    description: '启动时应用系统代理设置',
                    setup: () => applySessionProxy(startupSettings.network),
                }),
            )
            await pluginHost.use(
                createMainPlugin({
                    id: 'login-item',
                    name: '开机启动',
                    setup: () => applyLoginItem(startupSettings.window.launchAtLogin),
                }),
            )
            await pluginHost.use(
                createMainPlugin({
                    id: 'tray',
                    name: '系统托盘',
                    setup: () => createTray(),
                }),
            )
            await pluginHost.use(
                createMainPlugin({
                    id: 'engine-lifecycle',
                    name: '引擎生命周期',
                    description: '启动并守护引擎进程',
                    setup: () => {
                        // 首帧优先：窗口 ready-to-show 之后才启动引擎与数据同步。
                        void windowReady
                            .then(() => startEngine())
                            .catch((error: unknown) => {
                                mainLogger.error('Engine start failed', error)
                            })
                    },
                }),
            )
            await pluginHost.use(
                createMainPlugin({
                    id: 'updates',
                    name: '自动更新',
                    setup: () => {
                        const updateConfig = getConfigStore(appConfigPath(resolveConfigDir()))
                        setupAutoUpdates({
                            channel: () => updateConfig.get('updates.channel'),
                        })
                    },
                }),
            )
            await pluginHost.use(
                createMainPlugin({
                    id: 'system-events',
                    name: '系统事件',
                    description: '休眠恢复、解锁与显示器变化',
                    setup: () => {
                        // 休眠恢复与显示器变化后把窗口拉回可见区域，并通知渲染层重新拉取数据。
                        powerMonitor.on('resume', () => {
                            ensureWindowVisible(mainWindow)
                            mainWindow?.webContents.send('app:resume')
                        })
                        powerMonitor.on('unlock-screen', () => {
                            mainWindow?.webContents.send('app:resume')
                        })
                        screen.on('display-removed', () => {
                            for (const window of BrowserWindow.getAllWindows()) {
                                ensureWindowVisible(window)
                            }
                        })
                        screen.on('display-metrics-changed', () => {
                            ensureWindowVisible(mainWindow)
                            for (const window of BrowserWindow.getAllWindows()) {
                                applyWindowScale(window)
                            }
                        })
                    },
                }),
            )
            await pluginHost.use(
                createMainPlugin({
                    id: 'developer',
                    name: '开发者设置',
                    description: '命令行与持久化开发者选项',
                    setup: () => {
                        const persistedDeveloper =
                            readPersistedDeveloperSettings(resolveConfigDir())
                        forcedDeveloperSettings = parseDeveloperArgs(process.argv.slice(1))
                        applyDeveloperSettings({
                            developerMode:
                                forcedDeveloperSettings.developerMode ??
                                persistedDeveloper.developerMode,
                            debugApiPort:
                                forcedDeveloperSettings.debugApiPort === undefined
                                    ? persistedDeveloper.debugApiPort
                                    : forcedDeveloperSettings.debugApiPort,
                        })
                    },
                }),
            )
            await pluginHost.use(
                createMainPlugin({
                    id: 'open-files',
                    name: '系统打开文件',
                    setup: () => {
                        const initialPaths = parseMediaPaths(process.argv)
                        if (
                            initialPaths.length > 0 &&
                            !viewerController.openFromSystem(initialPaths)
                        ) {
                            focusMainWindow()
                        }
                    },
                }),
            )
        })().catch((error: unknown) => {
            mainLogger.error('Background component setup failed', error)
        })

        app.on('activate', () => {
            if (BrowserWindow.getAllWindows().length === 0) {
                createWindow()
            }
        })
    })

    app.on('before-quit', (event) => {
        quitting = true
        tray?.destroy()
        tray = null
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
}
