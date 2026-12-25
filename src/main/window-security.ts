/**
 * 窗口与导航的安全边界。
 *
 * 主进程只信任自己的渲染入口：同源子 frame、任意外部导航都不放行；
 * Pixiv 授权窗口走独立分区，只放行 *.pixiv.net。这些规则原先散在入口文件里，
 * 抽成独立模块后便于单测，也避免安全判断被后续改动稀释。
 */
import { BrowserWindow, session } from 'electron'
import type { WebContents } from 'electron'
import { isSameAppUrl } from './util/app-url'
import { mainLogger } from './util/logger'

/** Pixiv 内嵌授权使用的持久分区；授权链路要放行 *.pixiv.net 跳转，不受应用窗口 app:// 策略约束（SEC-05）。 */
const PIXIV_AUTH_PARTITION = 'persist:pixiv-auth'

/** 已加固过的 webContents；用于去重，避免 web-contents-created 与各创建点重复挂监听（SEC-06）。 */
const hardenedWebContents = new WeakSet<WebContents>()

/** 同一 webContents 允许的最大重载次数；超过后留给用户处理，避免无限重载。 */
const maxRenderReloadAttempts = 2

/** 各 webContents 已重载次数。 */
const reloadAttempts = new WeakMap<WebContents, number>()

/** 受信任的渲染入口地址：开发态是 dev server，生产态是 app://shell。 */
let trustedRendererUrl = 'app://shell'

/**
 * 设置受信任的渲染入口地址。
 *
 * @param url 开发态的 dev server 地址；正式版传 undefined
 * @returns 无
 */
export function setTrustedRendererUrl(url: string | undefined): void {
    trustedRendererUrl = url ?? 'app://shell'
}

/**
 * 校验页面 URL 是否属于受信任的渲染入口。
 *
 * @param url 页面 URL
 * @returns 是否允许处理
 */
function isTrustedFrameUrl(url: string): boolean {
    return isSameAppUrl(url, trustedRendererUrl)
}

/**
 * 校验 IPC 是否来自受信任的主框架。
 *
 * @param event IPC 事件
 * @returns 是否允许处理
 */
export function isTrustedSender(
    event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent,
): boolean {
    const frame = event.senderFrame
    // 只信任主框架：同源子 frame 也不得调用主进程能力。
    if (!frame || frame !== event.sender.mainFrame) {
        return false
    }
    return isTrustedFrameUrl(frame.url)
}

/**
 * 获取发送方对应的窗口。
 *
 * @param event IPC 事件
 * @returns 窗口或 null
 */
export function windowFrom(event: Electron.IpcMainInvokeEvent): BrowserWindow | null {
    return isTrustedSender(event) ? BrowserWindow.fromWebContents(event.sender) : null
}

/**
 * 判断是否允许导航到目标地址。
 *
 * @param url 目标地址
 * @returns 是否允许导航
 */
function isAllowedNavigation(url: string): boolean {
    return (
        isSameAppUrl(url, 'app://shell') ||
        Boolean(trustedRendererUrl !== 'app://shell' && isSameAppUrl(url, trustedRendererUrl))
    )
}

/**
 * 判断是否属于 Pixiv 授权窗口的 webContents（按分区对象识别）。
 *
 * @param contents 目标 webContents
 * @returns 是否为授权分区
 */
function isPixivAuthContents(contents: WebContents): boolean {
    try {
        return contents.session === session.fromPartition(PIXIV_AUTH_PARTITION)
    } catch {
        return false
    }
}

/**
 * 判断地址是否在 Pixiv 授权链路允许的站点内。
 *
 * @param url 目标地址
 * @returns 允许跳转返回 true
 */
function isPixivAuthUrl(url: string): boolean {
    try {
        const parsed = new URL(url)
        // 授权只允许 HTTPS 的 pixiv.net，拒绝明文降级、其它协议与带用户信息的地址。
        if (parsed.protocol !== 'https:') {
            return false
        }
        if (parsed.username.length > 0 || parsed.password.length > 0) {
            return false
        }
        const host = parsed.hostname.toLowerCase()
        if (host.endsWith('.')) {
            return false
        }
        return host === 'pixiv.net' || host.endsWith('.pixiv.net')
    } catch {
        return false
    }
}

/** 渲染进程崩溃后的重载策略。 */
export interface HardenWebContentsOptions {
    /** 应用是否正在退出：退出过程中不再重载。 */
    readonly isQuitting: () => boolean
}

/**
 * 收紧 webContents 的导航与新窗口能力。
 *
 * 统一关闭 `window.open`、跨源导航与 webview 挂载，是渲染层出现注入点时的第二道闸。
 *
 * @param contents 目标 webContents
 * @param options 重载策略
 * @returns 无
 */
export function hardenWebContents(contents: WebContents, options: HardenWebContentsOptions): void {
    // 只加固一次：web-contents-created 与 createWindow / viewer 各自再调会重复挂 will-navigate/
    // render-process-gone 监听，崩溃时 reloadAttempts 翻倍并重复 reload（SEC-06）。
    if (hardenedWebContents.has(contents)) {
        return
    }
    hardenedWebContents.add(contents)
    if (contents.isDestroyed()) {
        return
    }
    // Pixiv 授权窗兜底：全局拦截会把 app-api→accounts 的 302 一并拦掉致内嵌登录不可用，
    // 这里对该分区改为只放行 *.pixiv.net 跳转，仍禁 window.open / webview（SEC-05）。
    if (isPixivAuthContents(contents)) {
        contents.setWindowOpenHandler(() => ({ action: 'deny' }))
        const guardPixiv = (event: { preventDefault: () => void }, url: string): void => {
            if (!isPixivAuthUrl(url)) {
                event.preventDefault()
            }
        }
        contents.on('will-navigate', guardPixiv)
        contents.on('will-redirect', guardPixiv)
        contents.on('will-attach-webview', (event) => {
            event.preventDefault()
        })
        return
    }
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
    // 渲染进程崩溃：oom / 崩溃 / 启动失败时尝试重载一次，避免白屏卡死；同一 webContents 限 2 次防死循环。
    contents.on('render-process-gone', (_event, details) => {
        mainLogger.error('Render process gone', {
            reason: details.reason,
            exitCode: details.exitCode,
            url: contents.isDestroyed() ? '' : contents.getURL(),
        })
        if (contents.isDestroyed() || contents.isCrashed() || options.isQuitting()) {
            return
        }
        if (details.reason === 'clean-exit') {
            return
        }
        const attempts = reloadAttempts.get(contents) ?? 0
        if (attempts >= maxRenderReloadAttempts) {
            mainLogger.warn('Render process reload limit reached; leaving window for user action', {
                url: contents.getURL(),
            })
            return
        }
        reloadAttempts.set(contents, attempts + 1)
        contents.reload()
    })
}
