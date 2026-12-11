import {
    normalizeExternalUrl,
    type EngineConnectionState,
    type EngineEvent,
    type PictureXApi,
    type RequestEnvelope,
    type ResponseEnvelope,
    type UpdateStatus,
    type ViewerMediaState,
} from '@picturex/contracts'

/**
 * 浏览器模式下的引擎桥。
 *
 * 桌面端由 preload 注入 `window.picturex`；Web 端没有 preload，
 * 这里用同源 HTTP 请求与 SSE 事件补齐同一份契约。文件选择、系统更新等
 * 强桌面能力按「不支持」降级，调用方仍能正常浏览与管理服务器上的图库。
 */

/** 浏览器支持检查更新时的固定状态。 */
const unsupportedUpdateStatus: UpdateStatus = {
    phase: 'unsupported',
    currentVersion: 'web',
    channel: 'latest',
    supported: false,
    version: null,
    percent: null,
    checkedAt: null,
    error: null,
    releaseUrl: null,
    packageSize: null,
    packageSha512: null,
    signatureVerified: false,
}

/**
 * 把桌面自定义协议的媒体地址改写成同源 HTTP 地址。
 *
 * @param value 原始字符串
 * @returns 可放进 img.src 的地址
 */
function rewriteMediaUrl(value: string): string {
    return /^px(?:asset|file|cache):/.test(value)
        ? `/api/media?url=${encodeURIComponent(value)}`
        : value
}

/**
 * 递归改写响应中的媒体地址。
 *
 * @param value 任意响应数据
 * @param depth 当前深度，防止异常结构无限递归
 * @returns 改写后的副本
 */
function rewriteDeep<T>(value: T, depth = 0): T {
    if (depth > 12) {
        return value
    }
    if (typeof value === 'string') {
        return rewriteMediaUrl(value) as T
    }
    if (Array.isArray(value)) {
        return value.map((item) => rewriteDeep(item, depth + 1)) as T
    }
    if (typeof value === 'object' && value !== null) {
        const result: Record<string, unknown> = {}
        for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
            // Uint8Array / Blob 等二进制载荷不递归，避免把字节数组拆成普通对象。
            result[key] =
                ArrayBuffer.isView(item) || item instanceof Blob
                    ? item
                    : rewriteDeep(item, depth + 1)
        }
        return result as T
    }
    return value
}

/**
 * 浏览器端的会话凭据。
 *
 * 页面脚本完全拿不到引擎令牌：令牌只以 HttpOnly + SameSite=Strict 的 Cookie
 * 形式存在，同源 fetch 与 EventSource 会自动携带，服务端据此鉴权。
 * 页面被注入或插件越权时，既读不到 Cookie，也取不到可外带的令牌。
 */

/** 事件订阅者集合。 */
const eventListeners = new Set<(event: EngineEvent) => void>()
/** 连接状态订阅者集合。 */
const stateListeners = new Set<(state: EngineConnectionState) => void>()
/** 当前连接状态。 */
let connectionState: EngineConnectionState = 'connecting'
/** 共享的 SSE 连接。 */
let eventSource: EventSource | null = null

/**
 * 更新连接状态并通知订阅者。
 *
 * @param next 新状态
 * @returns 无
 */
function setConnectionState(next: EngineConnectionState): void {
    connectionState = next
    for (const listener of stateListeners) {
        listener(next)
    }
}

/**
 * 确保 SSE 事件流已连接。
 *
 * @returns 事件流
 */
function ensureEventSource(): EventSource {
    if (eventSource) {
        return eventSource
    }
    // 同源 EventSource 会自动携带 HttpOnly Cookie，令牌不必出现在 URL 里。
    const source = new EventSource('/api/events')
    source.onopen = () => {
        setConnectionState('ready')
    }
    source.onerror = () => {
        setConnectionState('restarting')
    }
    source.onmessage = (message) => {
        try {
            const event = JSON.parse(message.data) as EngineEvent
            for (const listener of eventListeners) {
                listener(event)
            }
        } catch {
            // 坏事件只丢弃当前条，不能拖垮整条事件流。
        }
    }
    eventSource = source
    return source
}

/**
 * 通过 HTTP 发送引擎请求。
 *
 * @param envelope 请求信封
 * @returns 响应信封
 * @throws {Error} 网络或解析失败时抛出
 */
async function invoke<T>(envelope: RequestEnvelope): Promise<ResponseEnvelope<T>> {
    // 凭据由同源 Cookie 携带；请求头里不再出现任何令牌。
    const response = await fetch('/api/engine', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(envelope),
    })
    if (!response.ok) {
        throw new Error(`引擎请求失败：HTTP ${String(response.status)}`)
    }
    const envelopeResponse = (await response.json()) as ResponseEnvelope<T>
    return rewriteDeep(envelopeResponse)
}

/**
 * 触发浏览器下载。
 *
 * @param blob 文件内容
 * @param filename 文件名
 * @returns 无
 */
function downloadBlob(blob: Blob, filename: string): void {
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = filename
    anchor.rel = 'noopener'
    document.body.append(anchor)
    anchor.click()
    anchor.remove()
    // 给浏览器留出读取 Blob 的时间再回收。
    setTimeout(() => URL.revokeObjectURL(url), 10_000)
}

/** 浏览器模式的预加载 API 实现。 */
function createWebApi(): PictureXApi {
    const subscribe = (): (() => void) => () => {
        // 浏览器没有系统文件关联与托盘，订阅即为空操作。
    }
    return {
        platform: 'web',
        versions: {
            electron: '',
            chrome: navigator.userAgent,
            node: '',
        },
        window: {
            minimize: async () => undefined,
            toggleMaximize: async () => false,
            close: async () => window.close(),
            isMaximized: async () => false,
            toggleFullscreen: async () => {
                if (document.fullscreenElement) {
                    await document.exitFullscreen()
                    return false
                }
                await document.documentElement.requestFullscreen()
                return true
            },
            isFullscreen: async () => document.fullscreenElement !== null,
            onMaximizedChange: () => () => undefined,
            getState: async () => ({
                maximized: false,
                minimized: false,
                fullscreen: document.fullscreenElement !== null,
                focused: document.hasFocus(),
            }),
            onStateChange: (listener) => {
                const emit = (): void => {
                    listener({
                        maximized: false,
                        minimized: false,
                        fullscreen: document.fullscreenElement !== null,
                        focused: document.hasFocus(),
                    })
                }
                document.addEventListener('fullscreenchange', emit)
                window.addEventListener('focus', emit)
                window.addEventListener('blur', emit)
                return () => {
                    document.removeEventListener('fullscreenchange', emit)
                    window.removeEventListener('focus', emit)
                    window.removeEventListener('blur', emit)
                }
            },
        },
        updates: {
            getStatus: async () => unsupportedUpdateStatus,
            check: async () => unsupportedUpdateStatus,
            install: async () => false,
            onStatus: () => () => undefined,
        },
        engine: {
            invoke,
            onEvent: (listener) => {
                eventListeners.add(listener)
                ensureEventSource()
                return () => {
                    eventListeners.delete(listener)
                }
            },
            onState: (listener) => {
                stateListeners.add(listener)
                listener(connectionState)
                return () => {
                    stateListeners.delete(listener)
                }
            },
            getState: async () => connectionState,
        },
        app: {
            onOpenFile: subscribe,
            onNavigate: subscribe,
            onResume: subscribe,
            pickDirectory: async () => null,
            pickFile: async () => null,
            pickFiles: async () => [],
            pickSavePath: async () => null,
            authorizePixiv: async () => null,
            cancelPixivAuthorize: async () => undefined,
            saveMediaAs: async (request) => {
                const response = await fetch(rewriteMediaUrl(request.sourceUrl))
                if (!response.ok) {
                    throw new Error(`读取媒体失败：HTTP ${String(response.status)}`)
                }
                downloadBlob(await response.blob(), request.suggestedName ?? 'picturex-media')
                return { path: request.suggestedName ?? '' }
            },
            saveBytes: async (request) => {
                const bytes = new Uint8Array(request.bytes)
                downloadBlob(new Blob([bytes]), request.suggestedName)
                return { path: request.targetPath ?? request.suggestedName }
            },
            applyDeveloperSettings: async () => undefined,
            applyAppearanceSettings: async () => undefined,
            applyLanguage: async () => undefined,
            applyNetworkSettings: async () => undefined,
            applyWindowSettings: async () => undefined,
            applyExtensionSettings: async () => undefined,
            openDataDirectory: async () => undefined,
            getMetrics: async () => ({ cpuPercent: 0, memoryMb: 0 }),
            chooseDataDirectory: async () => null,
            migrateDataDirectory: async () => undefined,
            getDebugApiStatus: async () => ({ enabled: false, port: null, url: null }),
            openExternal: async (url) => {
                // 与桌面端共用同一份白名单：渲染层被注入或插件越权时不能打开任意站点。
                const safe = normalizeExternalUrl(url)
                if (safe === null) {
                    throw new Error('链接非法')
                }
                window.open(safe, '_blank', 'noopener,noreferrer')
            },
            copyImage: async (url) => {
                if (!navigator.clipboard || typeof ClipboardItem === 'undefined') {
                    throw new Error('当前浏览器不支持写入图片剪贴板')
                }
                const response = await fetch(rewriteMediaUrl(url))
                const blob = await response.blob()
                // 剪贴板只接受 PNG：缓存图多是 webp，先转码再写入，失败时回退原始字节。
                const png = blob.type === 'image/png' ? blob : await toPngBlob(blob)
                await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })])
            },
            getPathForFile: () => '',
        },
        viewer: {
            getState: async (): Promise<ViewerMediaState | null> => null,
            openPaths: async (): Promise<ViewerMediaState | null> => null,
            step: async (): Promise<ViewerMediaState | null> => null,
            onMediaChanged: () => () => undefined,
        },
    }
}

/**
 * 把任意图片 Blob 转成 PNG。
 *
 * 浏览器剪贴板只认 PNG，而 Pixiv 缓存图是 webp；解码失败时原样返回，
 * 让剪贴板层面报错，而不是在这里吞掉失败。
 *
 * @param blob 原始图片
 * @returns PNG Blob；转码失败时为原始 Blob
 */
async function toPngBlob(blob: Blob): Promise<Blob> {
    try {
        const bitmap = await createImageBitmap(blob)
        const canvas = document.createElement('canvas')
        canvas.width = bitmap.width
        canvas.height = bitmap.height
        const context = canvas.getContext('2d')
        if (context === null) {
            return blob
        }
        context.drawImage(bitmap, 0, 0)
        bitmap.close()
        const encoded = await new Promise<Blob | null>((resolve) => {
            canvas.toBlob(resolve, 'image/png')
        })
        return encoded ?? blob
    } catch {
        return blob
    }
}

/**
 * 在浏览器环境安装 `window.picturex`。
 *
 * 桌面 preload 已注入时保留原对象，Web 构建与桌面构建因此可以共用入口。
 *
 * @returns 无
 */
export function installWebBridge(): void {
    if (typeof window === 'undefined' || window.picturex) {
        return
    }
    Object.defineProperty(window, 'picturex', {
        value: createWebApi(),
        configurable: false,
        writable: false,
    })
}
