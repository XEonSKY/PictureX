import { createHash, randomBytes } from 'node:crypto'
import { resolve } from 'node:path'
import { app, BrowserWindow, ipcMain, session, shell } from 'electron'
import { windowIpcChannels } from '@picturex/contracts'
import type { NetworkSettings } from '@picturex/contracts'

/**
 * Pixiv 授权 IPC 依赖的宿主能力。
 *
 * 主进程只注入发送方校验与网络设置读取，授权窗口逻辑完全在插件内。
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
 * 从回调 URL 提取授权码。
 *
 * @param url 回调地址
 * @returns 授权码；没有时返回 null
 */
function readPixivCallbackCode(url: string): string | null {
    if (
        !url.startsWith('pixiv://account/login') &&
        !url.startsWith('https://app-api.pixiv.net/web/v1/users/auth/pixiv/callback')
    ) {
        return null
    }
    try {
        return new URL(url).searchParams.get('code')
    } catch {
        return null
    }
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
    const code = readPixivCallbackCode(url)
    settlePixivAuth(code ? { code, verifier: pending.verifier } : null)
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
    if (network.proxyUrl.trim() === '') {
        await authSession.setProxy({ mode: 'system' })
        return
    }
    await authSession.setProxy({ proxyRules: network.proxyUrl.trim() })
}

/**
 * 授权窗口是否允许放行某个地址的证书错误。
 *
 * 授权窗口承载 OAuth 授权码：只对 Pixiv 自有域名放行，
 * 其它域名一律拒绝，避免中间人把登录页换掉后窃取授权码。
 *
 * @param url 发生证书错误的地址
 * @returns 允许放行时为 true
 */
function isPixivTrustedHost(url: string): boolean {
    try {
        const host = new URL(url).hostname.toLowerCase()
        return host === 'pixiv.net' || host.endsWith('.pixiv.net')
    } catch {
        return false
    }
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
    authWindow.webContents.on('certificate-error', (certEvent, url, error, _cert, callback) => {
        if (isPixivTrustedHost(url)) {
            certEvent.preventDefault()
            console.warn('[pixiv] 授权窗口放行证书错误：', url, error)
            callback(true)
            return
        }
        console.warn('[pixiv] 授权窗口拒绝非 Pixiv 域名的证书错误：', url, error)
        callback(false)
    })
    const poll = setInterval(() => {
        if (authWindow.isDestroyed()) {
            return
        }
        void authWindow.webContents
            .executeJavaScript('location.href')
            .then((href: unknown) => {
                if (typeof href !== 'string') {
                    return
                }
                const code = readPixivCallbackCode(href)
                if (code) {
                    settlePixivAuth({ code, verifier: pendingPixivAuth?.verifier ?? '' })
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
        const verifier = randomBytes(48).toString('base64url')
        const challenge = createHash('sha256').update(verifier).digest('base64url')
        // 系统浏览器走官方登录入口：它会自行 302 到 accounts，再带 state 回到 start。
        const loginUrl =
            'https://app-api.pixiv.net/web/v1/login' +
            `?code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256&client=pixiv-android`
        const result = new Promise<PixivAuthResult | null>((resolveAuth) => {
            const timer = setTimeout(() => {
                settlePixivAuth(null)
            }, 5 * 60_000)
            pendingPixivAuth = { verifier, finish: resolveAuth, timer }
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
