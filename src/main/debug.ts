import { unlinkSync, writeFileSync } from 'node:fs'
import { mainLogger } from './util/logger'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { app, type BrowserWindow } from 'electron'
import type { DebugApiStatus, DeveloperSettings } from '../renderer/contracts'
import { createConfigStore } from './service'
import { appConfigPath } from './util/app-config'

/** 默认本地调试 API 端口。 */
const defaultDebugApiPort = 8787

/** 本次进程的调试令牌；每次启动重新生成，随控制台输出交给人或自动化工具。 */
const sessionToken = randomBytes(16).toString('hex')

/** 请求体上限，防止调试服务被滥用。 */
const maxBodyBytes = 64 * 1024

/** 执行脚本上限。 */
const maxScriptLength = 20_000

/** 窗口尺寸下限与上限。 */
const minWindowWidth = 360
const minWindowHeight = 240
const maxWindowWidth = 4096
const maxWindowHeight = 4096

/** 视图键允许的字符。 */
const viewPattern = /^[a-z][a-z0-9-]{0,31}$/

/**
 * 判断端口是否可用。
 *
 * @param port 端口号
 * @returns 是否在 1024–65535 之间
 */
function isValidPort(port: number): boolean {
    return Number.isInteger(port) && port >= 1024 && port <= 65535
}

/**
 * 解析开发者相关启动参数与环境变量。
 *
 * 支持 `--developer` / `--devtools`、`--debug-api[=PORT]`，
 * 以及 `PX_DEVTOOLS=1`、`PX_DEBUG_API=PORT`。
 *
 * @param argv 启动参数
 * @param env 环境变量
 * @returns 覆盖持久设置的开发者选项
 */
export function parseDeveloperArgs(
    argv: readonly string[],
    env: NodeJS.ProcessEnv = process.env,
): Partial<DeveloperSettings> {
    // 打包版忽略一切开发者参数：避免被 env/CLI 注入打开调试 API 或 DevTools（SEC-07）。
    if (app.isPackaged) {
        return {}
    }
    const flags: { developerMode?: boolean; debugApiPort?: number | null } = {}
    for (const argument of argv) {
        if (argument === '--developer' || argument === '--devtools') {
            flags.developerMode = true
        }
        if (argument === '--debug-api') {
            flags.debugApiPort = defaultDebugApiPort
            continue
        }
        if (argument.startsWith('--debug-api=')) {
            const port = Number(argument.slice('--debug-api='.length))
            if (isValidPort(port)) {
                flags.debugApiPort = port
            }
        }
    }
    if (env['PX_DEVTOOLS'] === '1') {
        flags.developerMode = true
    }
    const envPort = Number(env['PX_DEBUG_API'] ?? '')
    if (isValidPort(envPort)) {
        flags.debugApiPort = envPort
    }
    return flags
}

/**
 * 读取已保存的开发者选项。
 *
 * 主进程启动早于引擎，直接读取 Electron 数据目录下的 `config.json`；
 * 文件缺失或损坏时返回关闭状态。
 *
 * @param configDir Electron 数据目录
 * @returns 开发者选项
 */
export function readPersistedDeveloperSettings(configDir: string): DeveloperSettings {
    const fallback: DeveloperSettings = { developerMode: false, debugApiPort: null }
    try {
        const store = createConfigStore({ filePath: appConfigPath(configDir) })
        const port = store.get('developer.debugApiPort')
        return {
            developerMode: store.get('developer.developerMode'),
            debugApiPort: typeof port === 'number' && isValidPort(port) ? port : null,
        }
    } catch {
        return fallback
    }
}

/** 调试 API 启动参数。 */
export interface DebugApiOptions {
    /** 监听端口 */
    readonly port: number
    /** 获取主窗口 */
    readonly getWindow: () => BrowserWindow | null
    /** 是否允许脚本与 DOM 读取（开发者模式或显式环境变量） */
    readonly allowScripts: () => boolean
    /** 获取当前查看器窗口；不提供时仅调试主窗口 */
    readonly getViewerWindow?: () => BrowserWindow | null
}

let server: Server | null = null
let activePort: number | null = null
/** 进入调试模式前的窗口内容尺寸，退出时恢复。 */
let debugRestoreSize: [number, number] | null = null

/**
 * 当前调试 API 端口。
 *
 * @returns 端口；未启动返回 null
 */
export function getDebugApiPort(): number | null {
    return activePort
}

/**
 * 读取本地调试 API 状态。
 *
 * 未启动时返回关闭状态；启用时给出监听端口与访问地址。
 * 访问地址不含调试令牌，令牌仍只在控制台输出。
 *
 * @returns 调试 API 状态
 */
export function readDebugApiStatus(): DebugApiStatus {
    if (activePort === null) {
        return { enabled: false, port: null, url: null }
    }
    return { enabled: true, port: activePort, url: `http://127.0.0.1:${String(activePort)}` }
}

/**
 * 校验请求头中的调试令牌。
 *
 * @param value 请求头原文
 * @returns 令牌匹配时返回 true
 */
function hasValidToken(value: string | string[] | undefined): boolean {
    if (typeof value !== 'string' || value.length !== sessionToken.length) {
        return false
    }
    return timingSafeEqual(Buffer.from(value, 'utf8'), Buffer.from(sessionToken, 'utf8'))
}

/**
 * 启动本地调试 API。
 *
 * 仅监听 127.0.0.1，要求携带本次进程的 `x-px-debug-token`，并拒绝浏览器来源。
 *
 * @param options 启动参数
 * @returns 启动结果；端口占用等失败返回 null
 */
export async function startDebugApi(options: DebugApiOptions): Promise<DebugApiStatus | null> {
    // 打包版直接拒绝启动调试 API，即使被 env/CLI 注入参数也不放行（SEC-07）。
    if (app.isPackaged) {
        mainLogger.warn('[debug] packaged build refused to start local debug API')
        return null
    }
    if (server && activePort === options.port) {
        return {
            enabled: true,
            port: options.port,
            url: `http://127.0.0.1:${String(options.port)}`,
        }
    }
    await stopDebugApi()
    const next = createServer((request, response) => {
        void handleRequest(
            options.getWindow,
            options.getViewerWindow,
            options.allowScripts,
            request,
            response,
        )
    })
    return new Promise<DebugApiStatus | null>((resolve) => {
        next.once('error', (error: Error) => {
            mainLogger.warn(`[debug] local debug API failed to start: ${error.message}`)
            resolve(null)
        })
        next.listen(options.port, '127.0.0.1', () => {
            server = next
            activePort = options.port
            const url = `http://127.0.0.1:${String(options.port)}`
            try {
                writeFileSync(join(app.getPath('userData'), 'debug-token'), sessionToken, {
                    mode: 0o600,
                })
            } catch (error) {
                // 令牌写入失败不应变成 listen 回调里的未捕获异常；仅告警，服务仍只在 127.0.0.1 监听（SEC-07）。
                mainLogger.warn(
                    '[debug] 写入调试令牌失败',
                    error instanceof Error ? error.message : error,
                )
            }
            mainLogger.info(
                `[debug] local debug API started: ${url} (token in userData/debug-token)`,
            )
            resolve({ enabled: true, port: options.port, url })
        })
    })
}

/**
 * 停止本地调试 API。
 *
 * @returns 无
 */
export async function stopDebugApi(): Promise<void> {
    const current = server
    server = null
    activePort = null
    if (!current) {
        return
    }
    const closed = new Promise<void>((resolve) => {
        current.close(() => {
            resolve()
        })
    })
    // 先断开 keep-alive 与在途连接，避免 close 回调被长连接无限期挂住；仍设超时兜底退出流程。
    current.closeIdleConnections?.()
    current.closeAllConnections?.()
    await Promise.race([
        closed,
        new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 2000)
            timer.unref?.()
        }),
    ])
    // 令牌文件只在本次进程内有效：退出即删除，避免长期可读的本机凭据。
    try {
        unlinkSync(join(app.getPath('userData'), 'debug-token'))
    } catch {
        // 文件不存在或已被删除都不影响停止流程。
    }
}

/**
 * 输出 JSON 响应。
 *
 * @param response HTTP 响应
 * @param status 状态码
 * @param body 响应体
 * @returns 无
 */
function sendJson(response: ServerResponse, status: number, body: unknown): void {
    const payload = JSON.stringify(body)
    response.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': Buffer.byteLength(payload),
    })
    response.end(payload)
}

/**
 * 读取并解析 JSON 请求体。
 *
 * @param request HTTP 请求
 * @returns 解析后的对象
 * @throws {Error} 请求体过大或不是 JSON 对象时抛出
 */
async function readJsonBody(request: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of request) {
        const buffer = chunk as Buffer
        size += buffer.length
        if (size > maxBodyBytes) {
            throw new Error('请求体过大')
        }
        chunks.push(buffer)
    }
    if (size === 0) {
        return {}
    }
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new Error('请求体必须是 JSON 对象')
    }
    return parsed as Record<string, unknown>
}

/**
 * 读取渲染层当前视图与窗口状态。
 *
 * 窗口几何信息不需要渲染层配合，始终可用；`view` 需要执行脚本，未开启脚本能力时
 * 返回 null，避免把「读 DOM」这条通道变成绕过开关的后门。
 *
 * @param window 主窗口
 * @param allowScripts 是否允许执行脚本
 * @returns 状态快照
 */
async function readState(
    window: BrowserWindow,
    allowScripts: boolean,
): Promise<Record<string, unknown>> {
    let view: string | null = null
    if (allowScripts) {
        try {
            view = (await window.webContents.executeJavaScript(
                `document.querySelector('.app-nav__item--active')?.getAttribute('data-view') ?? null`,
                true,
            )) as string | null
        } catch {
            view = null
        }
    }
    return {
        view,
        bounds: window.getContentBounds(),
        maximized: window.isMaximized(),
        minimized: window.isMinimized(),
        fullscreen: window.isFullScreen(),
        devToolsOpen: window.webContents.isDevToolsOpened(),
        title: window.getTitle(),
    }
}

/**
 * 在渲染层执行脚本。
 *
 * @param window 主窗口
 * @param code 脚本
 * @returns 执行结果
 */
async function evaluate(window: BrowserWindow, code: string): Promise<unknown> {
    if (code.length === 0 || code.length > maxScriptLength) {
        throw new Error('脚本长度非法')
    }
    return window.webContents.executeJavaScript(code, true)
}

/**
 * 处理一次调试请求。
 *
 * @param getWindow 获取主窗口
 * @param allowScripts 是否允许脚本与 DOM 读取
 * @param request HTTP 请求
 * @param response HTTP 响应
 * @returns 无
 */
async function handleRequest(
    getWindow: () => BrowserWindow | null,
    getViewerWindow: (() => BrowserWindow | null) | undefined,
    allowScripts: () => boolean,
    request: IncomingMessage,
    response: ServerResponse,
): Promise<void> {
    if (!hasValidToken(request.headers['x-px-debug-token'])) {
        sendJson(response, 403, { error: '缺少或无效的 x-px-debug-token' })
        return
    }
    /** 脚本能力：打包版永远关闭，开发版还要求显式开关。所有执行渲染层代码的入口共用它。 */
    const scriptsEnabled = (): boolean => !app.isPackaged && allowScripts()
    if (request.headers['origin'] !== undefined) {
        sendJson(response, 403, { error: '拒绝浏览器来源请求' })
        return
    }
    const window = getWindow()
    if (!window || window.isDestroyed()) {
        sendJson(response, 503, { error: '主窗口不可用' })
        return
    }
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    try {
        if (request.method === 'GET' && url.pathname === '/state') {
            sendJson(response, 200, await readState(window, scriptsEnabled()))
            return
        }
        if (request.method === 'GET' && url.pathname === '/screenshot') {
            const image = await window.webContents.capturePage()
            const png = image.toPNG()
            response.writeHead(200, {
                'Content-Type': 'image/png',
                'Cache-Control': 'no-store',
                'Content-Length': png.length,
            })
            response.end(png)
            return
        }
        if (request.method !== 'POST') {
            sendJson(response, 405, { error: '仅支持 GET /state、GET /screenshot 与 POST 接口' })
            return
        }
        const body = await readJsonBody(request)
        switch (url.pathname) {
            case '/view': {
                // 执行渲染层 click() 的入口必须与 /eval 同权，此前漏判会绕过 scriptsEnabled（SEC-07）。
                if (!scriptsEnabled()) {
                    sendJson(response, 404, { error: '脚本执行接口未启用' })
                    return
                }
                const view = body['view']
                if (typeof view !== 'string' || !viewPattern.test(view)) {
                    sendJson(response, 400, { error: 'view 非法' })
                    return
                }
                const selector = `.app-nav__item[data-view="${view}"]`
                const clicked = await evaluate(
                    window,
                    `(() => {
                        const element = document.querySelector(${JSON.stringify(selector)})
                        if (!element) return false
                        element.click()
                        return true
                    })()`,
                )
                sendJson(response, clicked === true ? 200 : 404, {
                    view,
                    changed: clicked === true,
                })
                return
            }
            case '/click': {
                // 同 /view：执行渲染层 click() 必须受 scriptsEnabled 约束（SEC-07）。
                if (!scriptsEnabled()) {
                    sendJson(response, 404, { error: '脚本执行接口未启用' })
                    return
                }
                const selector = body['selector']
                if (
                    typeof selector !== 'string' ||
                    selector.length === 0 ||
                    selector.length > 200
                ) {
                    sendJson(response, 400, { error: 'selector 非法' })
                    return
                }
                const clicked = await evaluate(
                    window,
                    `(() => {
                        const element = document.querySelector(${JSON.stringify(selector)})
                        if (!element) return false
                        element.click()
                        return true
                    })()`,
                )
                sendJson(response, clicked === true ? 200 : 404, { clicked: clicked === true })
                return
            }
            case '/size': {
                const width = Number(body['width'])
                const height = Number(body['height'])
                if (!Number.isFinite(width) || !Number.isFinite(height)) {
                    sendJson(response, 400, { error: 'width/height 非法' })
                    return
                }
                window.setContentSize(
                    Math.min(maxWindowWidth, Math.max(minWindowWidth, Math.round(width))),
                    Math.min(maxWindowHeight, Math.max(minWindowHeight, Math.round(height))),
                )
                sendJson(response, 200, { bounds: window.getContentBounds() })
                return
            }
            case '/window': {
                const action = body['action']
                switch (action) {
                    case 'maximize':
                        window.maximize()
                        break
                    case 'unmaximize':
                        window.unmaximize()
                        break
                    case 'minimize':
                        window.minimize()
                        break
                    case 'restore':
                        window.restore()
                        break
                    case 'fullscreen':
                        window.setFullScreen(true)
                        break
                    case 'exit-fullscreen':
                        window.setFullScreen(false)
                        break
                    case 'center':
                        window.center()
                        break
                    default:
                        sendJson(response, 400, { error: 'action 非法' })
                        return
                }
                sendJson(response, 200, await readState(window, scriptsEnabled()))
                return
            }
            case '/debug-mode': {
                if (!scriptsEnabled()) {
                    sendJson(response, 404, { error: '脚本执行接口未启用' })
                    return
                }
                const enabled = body['enabled'] === true
                if (enabled) {
                    if (debugRestoreSize === null) {
                        debugRestoreSize = window.getContentSize() as [number, number]
                    }
                    // 调试统一 1280×720：断言坐标与布局时不受用户当前窗口尺寸影响。
                    window.setContentSize(1280, 720)
                    window.center()
                } else if (debugRestoreSize !== null) {
                    const [width, height] = debugRestoreSize
                    debugRestoreSize = null
                    window.setContentSize(width, height)
                }
                await window.webContents.executeJavaScript(
                    `window.dispatchEvent(new CustomEvent('px:debug-lock', { detail: { enabled: ${enabled ? 'true' : 'false'} } }))`,
                    true,
                )
                const [width, height] = window.getContentSize() as [number, number]
                sendJson(response, 200, { enabled, size: { width, height } })
                return
            }
            case '/dom': {
                // 只读取渲染结果、不执行调用方脚本，但它同样在渲染层跑代码，必须与 /eval 同权。
                if (!scriptsEnabled()) {
                    sendJson(response, 404, { error: '脚本执行接口未启用' })
                    return
                }
                const selector = body['selector']
                if (
                    typeof selector !== 'string' ||
                    selector.length === 0 ||
                    selector.length > 300
                ) {
                    sendJson(response, 400, { error: 'selector 非法' })
                    return
                }
                const wantHtml = body['html'] === true
                const result = await evaluate(
                    window,
                    `(() => {
                        const elements = Array.from(document.querySelectorAll(${JSON.stringify(selector)})).slice(0, 50)
                        return elements.map((element) => {
                            const box = element.getBoundingClientRect()
                            return {
                                tag: element.tagName.toLowerCase(),
                                text: (element.innerText || element.textContent || '').trim().slice(0, 2000),
                                html: ${wantHtml ? 'element.innerHTML.slice(0, 4000)' : "''"},
                                value: element instanceof HTMLInputElement ? element.value : null,
                                visible: box.width > 0 && box.height > 0,
                                box: { x: box.x, y: box.y, width: box.width, height: box.height },
                            }
                        })
                    })()`,
                )
                sendJson(response, 200, {
                    selector,
                    count: Array.isArray(result) ? result.length : 0,
                    elements: result,
                })
                return
            }
            case '/viewer-eval': {
                // 独立查看器窗口没有自己的调试入口，白屏与布局问题只能靠这条通道排查。
                if (!scriptsEnabled()) {
                    sendJson(response, 404, { error: '脚本执行接口未启用' })
                    return
                }
                const code = body['code']
                if (typeof code !== 'string') {
                    sendJson(response, 400, { error: 'code 非法' })
                    return
                }
                const viewer = getViewerWindow?.() ?? null
                if (!viewer || viewer.isDestroyed()) {
                    sendJson(response, 503, { error: '查看器窗口不可用' })
                    return
                }
                sendJson(response, 200, { result: await evaluate(viewer, code) })
                return
            }
            case '/eval': {
                if (!scriptsEnabled()) {
                    sendJson(response, 404, { error: '脚本执行接口未启用' })
                    return
                }
                const code = body['code']
                if (typeof code !== 'string') {
                    sendJson(response, 400, { error: 'code 非法' })
                    return
                }
                sendJson(response, 200, { result: await evaluate(window, code) })
                return
            }
            default:
                sendJson(response, 404, { error: '未知接口' })
        }
    } catch (error) {
        sendJson(response, 400, {
            error: error instanceof Error ? error.message : '调试请求失败',
        })
    }
}
