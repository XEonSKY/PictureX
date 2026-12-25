import { randomBytes } from 'node:crypto'
import { resolve } from 'node:path'
import { app, BrowserWindow, ipcMain, session, shell } from 'electron'
import { buildProxyUrl, windowIpcChannels } from '../../renderer/contracts'
import type { NetworkSettings } from '../../renderer/contracts'
import { matchesPixivState, readPixivCallbackCode } from './auth-callback'
import {
    buildPixivLoginUrl,
    generatePixivCodeVerifier,
    pixivCodeChallenge,
} from '../domain/pixiv/oauth'

/**
 * Pixiv 授权 IPC 依赖的宿主能力。
 *
 * 主进程只注入发送方校验与网络设置读取，授权窗口逻辑完全在模块内。
 */
export interface PixivAuthHost {
    /**
     * 校验 IPC 是否来自受信任的主框架。
     *
     * @param event IPC 事件
     * @returns 是否允许处理
     */
    isTrustedSender(event: Electron.IpcMainInvokeEvent): boolean
    /**
     * 读取启动阶段持久化的网络设置。
     *
     * @returns 网络设置
     */
    readNetworkSettings(): NetworkSettings
    /**
     * 可选日志输出；缺省时不输出。
     *
     * @param message 消息
     * @param detail 附加信息
     * @returns 无
     */
    log?(message: string, detail?: unknown): void
}

/** Pixiv 授权回调结果。 */
interface PixivAuthResult {
    /** 授权码 */
    readonly code: string
    /** PKCE verifier */
    readonly verifier: string
}

/** 进行中的 Pixiv 授权。 */
interface PendingPixivAuth {
    /** PKCE verifier */
    readonly verifier: string
    /** 防伪 state，回调必须原样带回 */
    readonly state: string
    /** 完成回调 */
    readonly finish: (result: PixivAuthResult | null) => void
    /** 超时计时器 */
    readonly timer: ReturnType<typeof setTimeout>
}

/** 待完成的 Pixiv 授权；同一时间只允许一个。 */
let pendingPixivAuth: PendingPixivAuth | null = null

/** 兜底授权窗口；取消时一并关闭。 */
let activePixivAuthWindow: BrowserWindow | null = null

/**
 * 结束当前 Pixiv 授权。
 *
 * @param result 授权结果；取消或失败时为 null
 * @returns 无
 */
function settlePixivAuth(result: PixivAuthResult | null): void {
    const pending = pendingPixivAuth
    if (!pending) {
        return
    }
    pendingPixivAuth = null
    clearTimeout(pending.timer)
    const window = activePixivAuthWindow
    activePixivAuthWindow = null
    if (window && !window.isDestroyed()) {
        window.destroy()
    }
    pending.finish(result)
}

/**
 * 处理系统协议回调。
 *
 * @param url 协议地址
 * @returns 是否为本应用的 Pixiv 授权回调
 */
export function handlePixivProtocol(url: string): boolean {
    if (!url.startsWith('pixiv://')) {
        return false
    }
    const pending = pendingPixivAuth
    if (!pending) {
        return true
    }
    const callback = readPixivCallbackCode(url)
    if (!callback || !matchesPixivState(callback.state, pending.state)) {
        settlePixivAuth(null)
        return true
    }
    settlePixivAuth({ code: callback.code, verifier: pending.verifier })
    return true
}

/**
 * 注册 pixiv:// 协议，供系统浏览器回调。
 *
 * @returns 注册成功时为 true
 */
export function registerPixivAuthProtocol(): boolean {
    try {
        if (process.defaultApp && process.argv.length >= 2) {
            return app.setAsDefaultProtocolClient('pixiv', process.execPath, [
                resolve(process.argv[1] ?? ''),
            ])
        }
        return app.setAsDefaultProtocolClient('pixiv')
    } catch {
        return false
    }
}

/**
 * 按设置给授权会话应用 Pixiv 模块代理。
 *
 * @param network 网络代理选项
 * @param authSession 授权会话
 * @returns 无
 */
async function applyPixivAuthProxy(
    network: NetworkSettings,
    authSession: Electron.Session,
): Promise<void> {
    const enabled =
        network.proxyMode !== 'none' && (network.proxyScope === 'all' || network.proxyModules.pixiv)
    if (!enabled) {
        await authSession.setProxy({ mode: 'direct' })
        return
    }
    if (network.proxyMode === 'system') {
        await authSession.setProxy({ mode: 'system' })
        return
    }
    const proxy = buildProxyUrl(network)
    if (proxy === '') {
        await authSession.setProxy({ mode: 'system' })
        return
    }
    await authSession.setProxy({ proxyRules: proxy })
}

/**
 * 协议注册失败时的内嵌窗口兜底。
 *
 * 不拦截任何导航：只轮询当前 URL，等 Pixiv 自己跳到回调地址。
 *
 * @param host 宿主能力
 * @param loginUrl accounts 登录地址
 * @returns 无
 */
async function openPixivAuthWindow(host: PixivAuthHost, loginUrl: string): Promise<void> {
    const authSession = session.fromPartition('persist:pixiv-auth')
    // 每次打开授权窗前清空该持久分区：登出走引擎路由、无法触达 Electron 会话，这里确保上一轮
    // 登出残留的 Pixiv 登录 Cookie 不会被带进新一轮授权（避免会话「复活」，PIX-03）。
    await authSession.clearStorageData()
    // 授权窗同样不需要任何系统权限；此前只有 defaultSession 设了拒绝处理器，该持久分区仍走 Electron
    // 默认放行策略。这里对授权分区补同样的拒绝（SEC-04）。
    authSession.setPermissionRequestHandler((_contents, _permission, callback) => {
        callback(false)
    })
    authSession.setPermissionCheckHandler(() => false)
    await applyPixivAuthProxy(host.readNetworkSettings(), authSession)
    const authWindow = new BrowserWindow({
        width: 480,
        height: 760,
        show: true,
        title: 'Pixiv 登录',
        autoHideMenuBar: true,
        webPreferences: {
            contextIsolation: true,
            sandbox: true,
            nodeIntegration: false,
            partition: 'persist:pixiv-auth',
        },
    })
    const chromeUserAgent =
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36'
    authSession.setUserAgent(chromeUserAgent)
    authWindow.webContents.setUserAgent(chromeUserAgent)
    // 不注册 certificate-error 放行：授权窗口承载 OAuth 授权码与 refresh token，
    // 证书错误一律按 Electron 默认拒绝，避免中间人替换登录页后窃取凭证。
    authWindow.webContents.on('certificate-error', (_event, url, error, _cert, callback) => {
        host.log?.('授权窗口拒绝证书错误的地址', { url, error })
        callback(false)
    })
    /**
     * 捕获内嵌窗口的授权回调。
     *
     * 自定义 scheme 导航可能被 Chromium 直接拦截（不会停留在地址栏里），
     * 因此不能只轮询 location.href，还要从导航事件里取回调 URL。
     *
     * @param url 即将导航或加载失败的地址
     * @returns 已处理回调时为 true
     */
    const captureCallback = (url: string): boolean => {
        const callback = readPixivCallbackCode(url)
        const pending = pendingPixivAuth
        if (!callback || !pending) {
            return false
        }
        if (!matchesPixivState(callback.state, pending.state)) {
            host.log?.('授权回调 state 不匹配', { url: url.split('?')[0] })
            settlePixivAuth(null)
            return true
        }
        settlePixivAuth({ code: callback.code, verifier: pending.verifier })
        return true
    }
    authWindow.webContents.on('will-navigate', (details) => {
        if (details.isMainFrame && captureCallback(details.url)) {
            details.preventDefault()
        }
    })
    authWindow.webContents.on('will-redirect', (details) => {
        if (details.isMainFrame && captureCallback(details.url)) {
            details.preventDefault()
        }
    })
    authWindow.webContents.on('did-start-navigation', (details) => {
        if (details.isMainFrame && !details.isSameDocument) {
            captureCallback(details.url)
        }
    })
    authWindow.webContents.on(
        'did-fail-load',
        (_event, _errorCode, errorDescription, validatedURL) => {
            if (!captureCallback(validatedURL)) {
                host.log?.('授权窗口加载失败', { errorDescription, validatedURL })
            }
        },
    )
    const poll = setInterval(() => {
        if (authWindow.isDestroyed()) {
            return
        }
        void authWindow.webContents
            .executeJavaScript('location.href')
            .then((href: unknown) => {
                if (typeof href === 'string') {
                    captureCallback(href)
                }
            })
            .catch(() => {})
    }, 400)
    activePixivAuthWindow = authWindow
    authWindow.on('closed', () => {
        clearInterval(poll)
        if (activePixivAuthWindow === authWindow) {
            activePixivAuthWindow = null
        }
        settlePixivAuth(null)
    })
    authWindow.webContents.on('did-finish-load', () => {
        authWindow.show()
        authWindow.focus()
    })
    await authWindow.loadURL(loginUrl).catch(() => {})
}

/**
 * 注册 Pixiv 授权与取消 IPC。
 *
 * @param host 宿主能力
 * @returns 无
 */
export function registerPixivIpc(host: PixivAuthHost): void {
    ipcMain.handle(windowIpcChannels.pixivAuthorize, async (event) => {
        if (!host.isTrustedSender(event)) {
            throw new Error('Untrusted sender')
        }
        if (pendingPixivAuth) {
            throw new Error('Pixiv 授权已在进行')
        }
        // 与 PIXEZ 同款：128 位 code_verifier + SHA256 base64url challenge，登录 URL 不附加额外参数。
        const verifier = generatePixivCodeVerifier()
        const state = randomBytes(16).toString('base64url')
        const challenge = pixivCodeChallenge(verifier)
        const loginUrl = buildPixivLoginUrl(challenge)
        const result = new Promise<PixivAuthResult | null>((resolveAuth) => {
            const timer = setTimeout(() => {
                settlePixivAuth(null)
            }, 5 * 60_000)
            pendingPixivAuth = { verifier, state, finish: resolveAuth, timer }
        })
        // 优先用系统浏览器：内嵌 Chromium 在账号选择页会被 Pixiv 的反爬拦成 ERR_ABORTED。
        if (registerPixivAuthProtocol()) {
            try {
                await shell.openExternal(loginUrl)
            } catch {
                void openPixivAuthWindow(host, loginUrl)
            }
        } else {
            void openPixivAuthWindow(host, loginUrl)
        }
        return await result
    })

    ipcMain.handle(windowIpcChannels.pixivAuthorizeCancel, (event) => {
        if (!host.isTrustedSender(event)) {
            throw new Error('Untrusted sender')
        }
        settlePixivAuth(null)
    })
}
