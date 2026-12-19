import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { IpcRendererEvent } from 'electron'
// 类型逐个从子模块引入：barrel 的 import type 语句在打包时可能被保留为副作用导入，
// 把整份契约（含 zod）拖进沙箱 preload，preload 体积会从 ~30KB 涨到 ~300KB。
import type { DebugApiStatus } from '../renderer/contracts/schemas'
import type { PictureXApi } from '../renderer/contracts/window-api'
import type { EngineConnectionState } from '../renderer/contracts/engine-api'
import type { EngineEvent } from '../renderer/contracts/events'
import type { EnginePortMessage } from '../renderer/contracts/engine-port'
import type { ResponseEnvelope, RequestEnvelope } from '../renderer/contracts'
import type {
    OpenFileRequest,
    PictureXWindowState,
    PickFileOptions,
    PickSavePathOptions,
    SaveBytesRequest,
    SaveMediaAsRequest,
    SavedFile,
    ViewerMediaState,
} from '../renderer/contracts/window-api'
import type { UpdateStatus } from '../renderer/contracts/update-api'
import { resolveRouteTimeout } from '../renderer/contracts/route-timeouts'
import { windowIpcChannels } from '../renderer/contracts/window-ipc-channels'
import { enginePortChannels } from '../renderer/contracts/window-api'
import { shouldDropEnginePort, shouldRequestEnginePort } from './lib/engine-port'

/** 最小 MessagePort 结构。 */
interface PortLike {
    onmessage: ((event: { data: unknown }) => void) | null
    postMessage: (message: unknown) => void
    start: () => void
    close?: () => void
}

/** 待响应请求。 */
interface PendingRequest {
    resolve: (response: ResponseEnvelope<unknown>) => void
    timer: ReturnType<typeof setTimeout>
}

/** 默认请求超时，适用于绝大多数读操作。 */
const requestTimeoutMs = 30_000

/** 长耗时操作的超时上限，覆盖导出、测速、打标与旧库转换。 */
const longRequestTimeoutMs = 10 * 60_000

/**
 * 按路由契约声明的超时语义选择请求超时。
 *
 * 长任务（sharp 转码、模型推理、全表扫描、缩略图预热、Pixiv 动效转换含框架下载与 ffmpeg）
 * 由路由定义标注，单张图片耗时几十毫秒，整册处理可达数分钟，不能用读操作的 10 秒上限；
 * 未标注的路由一律使用默认短超时。
 *
 * @param envelope 请求信封
 * @returns 超时毫秒数
 */
function timeoutFor(envelope: RequestEnvelope): number {
    return resolveRouteTimeout(envelope.method, envelope.path) === 'long'
        ? longRequestTimeoutMs
        : requestTimeoutMs
}

const pending = new Map<string, PendingRequest>()
const queued = new Map<string, RequestEnvelope>()
const eventListeners = new Set<(event: EngineEvent) => void>()
const stateListeners = new Set<(state: EngineConnectionState) => void>()

let enginePort: PortLike | null = null
/** 是否已有在途的端口请求，避免重复握手。 */
let handshakeRequested = false

/**
 * 释放当前引擎端口：关闭端口并立即失败所有挂起请求。
 *
 * 引擎重启、不可用或页面重新加载后旧端口不会再有响应，
 * 必须立即失败而不是等待请求超时。
 *
 * @param reason 失败原因
 * @returns 无
 */
function dropEnginePort(reason: string): void {
    const port = enginePort
    enginePort = null
    handshakeRequested = false
    port?.close?.()
    failPending(reason)
}

/**
 * 更新连接状态并通知订阅者。
 *
 * 引擎进入重启或不可用时端口已失效，先释放端口再广播状态。
 *
 * @param state 新状态
 * @returns 无
 */
function setEngineState(state: EngineConnectionState): void {
    if (shouldDropEnginePort(state)) {
        dropEnginePort(state === 'restarting' ? '引擎重启中' : '引擎不可用')
    }
    for (const listener of stateListeners) {
        listener(state)
    }
    if (
        shouldRequestEnginePort({
            state,
            hasPort: enginePort !== null,
            requested: handshakeRequested,
        })
    ) {
        handshakeRequested = true
        ipcRenderer.send(enginePortChannels.request)
    }
}

/**
 * 处理端口消息。
 * @param event 消息事件
 * @returns 无
 */
function handlePortMessage(event: { data: unknown }): void {
    const message = event.data as EnginePortMessage
    if (message.kind === 'event') {
        for (const listener of eventListeners) {
            listener(message.event)
        }
        return
    }
    if (message.kind === 'response') {
        const entry = pending.get(message.id)
        if (!entry) {
            return
        }
        pending.delete(message.id)
        clearTimeout(entry.timer)
        entry.resolve(message.response)
    }
}

/**
 * 创建失败响应。
 * @param message 说明
 * @returns 失败信封
 */
function unavailable(message: string): ResponseEnvelope<unknown> {
    return { ok: false, error: { code: 'UNAVAILABLE', message } }
}

/**
 * 失败所有等待中的请求（引擎重启、端口替换或断开时）。
 * @param message 失败原因
 * @returns 无
 */
function failPending(message: string): void {
    for (const [id, request] of pending) {
        clearTimeout(request.timer)
        pending.delete(id)
        request.resolve(unavailable(message))
    }
    queued.clear()
}

ipcRenderer.on(enginePortChannels.deliver, (event: IpcRendererEvent) => {
    const port = event.ports[0] as unknown as PortLike | undefined
    if (!port) {
        return
    }
    if (enginePort) {
        // 冗余握手（例如就绪事件与页面加载完成各触发一次）时保留现有端口，
        // 端口真正替换只发生在引擎重启后，那条路径已先释放端口并失败挂起请求。
        port.close?.()
        return
    }
    handshakeRequested = false
    enginePort = port
    port.onmessage = handlePortMessage
    port.start()
    for (const [id, envelope] of queued) {
        queued.delete(id)
        port.postMessage({ kind: 'request', envelope })
    }
})

ipcRenderer.on(
    enginePortChannels.state,
    (_event: IpcRendererEvent, state: EngineConnectionState) => {
        setEngineState(state)
    },
)

const api: PictureXApi = {
    platform: process.platform,
    versions: {
        electron: process.versions.electron ?? '',
        chrome: process.versions.chrome ?? '',
        node: process.versions.node,
    },
    window: {
        minimize: () => ipcRenderer.invoke(windowIpcChannels.windowMinimize) as Promise<void>,
        toggleMaximize: () =>
            ipcRenderer.invoke(windowIpcChannels.windowToggleMaximize) as Promise<boolean>,
        close: () => ipcRenderer.invoke(windowIpcChannels.windowClose) as Promise<void>,
        isMaximized: () =>
            ipcRenderer.invoke(windowIpcChannels.windowIsMaximized) as Promise<boolean>,
        toggleFullscreen: () =>
            ipcRenderer.invoke(windowIpcChannels.windowSetFullscreen) as Promise<boolean>,
        isFullscreen: () =>
            ipcRenderer.invoke(windowIpcChannels.windowIsFullscreen) as Promise<boolean>,
        getState: () =>
            ipcRenderer.invoke(
                windowIpcChannels.windowGetState,
            ) as Promise<PictureXWindowState | null>,
        onStateChange: (listener) => {
            const handler = (_event: IpcRendererEvent, state: PictureXWindowState): void => {
                listener(state)
            }
            ipcRenderer.on('window:state-changed', handler)
            return () => {
                ipcRenderer.removeListener('window:state-changed', handler)
            }
        },
        onMaximizedChange: (listener) => {
            const handler = (_event: IpcRendererEvent, maximized: boolean): void => {
                listener(maximized)
            }
            ipcRenderer.on('window:maximized-changed', handler)
            return () => {
                ipcRenderer.removeListener('window:maximized-changed', handler)
            }
        },
    },
    engine: {
        invoke: <T = unknown>(
            envelope: RequestEnvelope,
            options?: { signal?: AbortSignal },
        ): Promise<ResponseEnvelope<T>> => {
            const { signal } = options ?? {}
            return new Promise<ResponseEnvelope<T>>((resolve) => {
                let settled = false
                const finish = (response: ResponseEnvelope<T>): void => {
                    if (settled) {
                        return
                    }
                    settled = true
                    signal?.removeEventListener('abort', onAbort)
                    resolve(response)
                }
                const onAbort = (): void => {
                    const entry = pending.get(envelope.id)
                    pending.delete(envelope.id)
                    queued.delete(envelope.id)
                    if (entry) {
                        clearTimeout(entry.timer)
                    }
                    // 告诉引擎停掉在途处理：切相册/筛选时旧请求不再占用计算。
                    if (enginePort) {
                        enginePort.postMessage({ kind: 'cancel', id: envelope.id })
                    }
                    finish({ ok: false, error: { code: 'UNAVAILABLE', message: '请求已取消' } })
                }
                const timer = setTimeout(() => {
                    pending.delete(envelope.id)
                    queued.delete(envelope.id)
                    // 超时后告诉引擎中止这次请求：用户重试时不会有两份同样的活儿并行。
                    if (enginePort) {
                        enginePort.postMessage({ kind: 'cancel', id: envelope.id })
                    }
                    finish(unavailable('引擎响应超时') as ResponseEnvelope<T>)
                }, timeoutFor(envelope))
                pending.set(envelope.id, {
                    resolve: (response) => {
                        clearTimeout(timer)
                        finish(response as ResponseEnvelope<T>)
                    },
                    timer,
                })
                signal?.addEventListener('abort', onAbort, { once: true })
                if (signal?.aborted === true) {
                    onAbort()
                    return
                }
                if (enginePort) {
                    enginePort.postMessage({ kind: 'request', envelope })
                } else {
                    queued.set(envelope.id, envelope)
                }
            })
        },
        onEvent: (listener) => {
            eventListeners.add(listener)
            return () => {
                eventListeners.delete(listener)
            }
        },
        onState: (listener) => {
            stateListeners.add(listener)
            return () => {
                stateListeners.delete(listener)
            }
        },
        getState: () =>
            ipcRenderer.invoke(windowIpcChannels.engineGetState) as Promise<EngineConnectionState>,
        restart: () =>
            ipcRenderer.invoke(windowIpcChannels.engineRestart) as Promise<EngineConnectionState>,
    },
    updates: {
        getStatus: () =>
            ipcRenderer.invoke(windowIpcChannels.updatesGetStatus) as Promise<UpdateStatus>,
        check: () => ipcRenderer.invoke(windowIpcChannels.updatesCheck) as Promise<UpdateStatus>,
        install: () => ipcRenderer.invoke(windowIpcChannels.updatesInstall) as Promise<boolean>,
        onStatus: (listener) => {
            const handler = (_event: IpcRendererEvent, status: UpdateStatus): void => {
                listener(status)
            }
            ipcRenderer.on('updates:status', handler)
            return () => {
                ipcRenderer.removeListener('updates:status', handler)
            }
        },
    },
    app: {
        onOpenFile: (listener) => {
            const handler = (_event: IpcRendererEvent, file: OpenFileRequest): void => {
                listener(file)
            }
            ipcRenderer.on('app:open-file', handler)
            return () => {
                ipcRenderer.removeListener('app:open-file', handler)
            }
        },
        onNavigate: (listener) => {
            const handler = (_event: IpcRendererEvent, view: string): void => {
                listener(view)
            }
            ipcRenderer.on('app:navigate', handler)
            return () => {
                ipcRenderer.removeListener('app:navigate', handler)
            }
        },
        onResume: (listener) => {
            const handler = (): void => {
                listener()
            }
            ipcRenderer.on('app:resume', handler)
            return () => {
                ipcRenderer.removeListener('app:resume', handler)
            }
        },
        pickDirectory: () =>
            ipcRenderer.invoke(windowIpcChannels.dialogPickDirectory) as Promise<string | null>,
        pickFile: (options?: PickFileOptions) =>
            ipcRenderer.invoke(windowIpcChannels.dialogPickFile, options ?? {}) as Promise<
                string | null
            >,
        pickFiles: (options?: PickFileOptions) =>
            ipcRenderer.invoke(windowIpcChannels.dialogPickFiles, options ?? {}) as Promise<
                string[]
            >,
        pickSavePath: (options?: PickSavePathOptions) =>
            ipcRenderer.invoke(windowIpcChannels.dialogPickSavePath, options ?? {}) as Promise<
                string | null
            >,
        authorizePixiv: () =>
            ipcRenderer.invoke(windowIpcChannels.pixivAuthorize) as Promise<{
                code: string
                verifier: string
            } | null>,
        cancelPixivAuthorize: () =>
            ipcRenderer.invoke(windowIpcChannels.pixivAuthorizeCancel) as Promise<void>,
        saveMediaAs: (request: SaveMediaAsRequest) =>
            ipcRenderer.invoke(
                windowIpcChannels.appSaveMediaAs,
                request,
            ) as Promise<SavedFile | null>,
        saveBytes: (request: SaveBytesRequest) =>
            ipcRenderer.invoke(
                windowIpcChannels.appSaveBytes,
                request,
            ) as Promise<SavedFile | null>,
        applyDeveloperSettings: (settings) =>
            ipcRenderer.invoke(windowIpcChannels.debugApply, settings) as Promise<void>,
        applyAppearanceSettings: (settings) =>
            ipcRenderer.invoke(windowIpcChannels.appApplyAppearance, settings) as Promise<void>,
        applyLanguage: (language) =>
            ipcRenderer.invoke(windowIpcChannels.appApplyLanguage, { language }) as Promise<void>,
        applyNetworkSettings: (settings) =>
            ipcRenderer.invoke(windowIpcChannels.appApplyNetwork, settings) as Promise<void>,
        applyWindowSettings: (settings) =>
            ipcRenderer.invoke(windowIpcChannels.appApplyWindow, settings) as Promise<void>,
        openDataDirectory: () =>
            ipcRenderer.invoke(windowIpcChannels.appOpenDataDir) as Promise<void>,
        watchMetrics: (listener) => {
            const handler = (
                _event: unknown,
                sample: { cpuPercent: number; memoryMb: number },
            ): void => {
                listener(sample)
            }
            ipcRenderer.on('app:metrics', handler)
            void ipcRenderer.invoke(windowIpcChannels.appMetricsWatchStart)
            return () => {
                ipcRenderer.removeListener('app:metrics', handler)
                void ipcRenderer.invoke(windowIpcChannels.appMetricsWatchStop)
            }
        },
        chooseDataDirectory: () =>
            ipcRenderer.invoke(windowIpcChannels.dataChooseDirectory) as Promise<string | null>,
        migrateDataDirectory: (targetDir) =>
            ipcRenderer.invoke(windowIpcChannels.dataMigrate, targetDir) as Promise<void>,
        getDebugApiStatus: () =>
            ipcRenderer.invoke(windowIpcChannels.debugStatus) as Promise<DebugApiStatus>,
        openExternal: (url) =>
            ipcRenderer.invoke(windowIpcChannels.appOpenExternal, url) as Promise<void>,
        copyImage: (url) =>
            ipcRenderer.invoke(windowIpcChannels.appCopyImage, url) as Promise<void>,
        getPathForFile: (file) => {
            // 沙箱下拖拽得到的 File 不携带路径，必须用 webUtils 由主进程侧解析。
            const resolved = (
                webUtils as unknown as { getPathForFile(target: unknown): string }
            ).getPathForFile(file)
            if (typeof resolved !== 'string' || resolved.length === 0) {
                return ''
            }
            // 登记为「用户已选中」的路径：主进程据此判断 viewer:open-paths 的来路。
            // 同一渲染进程内 send 先于后续 invoke，主进程会先处理这条登记。
            ipcRenderer.send(windowIpcChannels.viewerRegisterPaths, [resolved])
            return resolved
        },
    },
    viewer: {
        getState: () =>
            ipcRenderer.invoke(
                windowIpcChannels.viewerGetState,
            ) as Promise<ViewerMediaState | null>,
        openPaths: (paths) =>
            ipcRenderer.invoke(
                windowIpcChannels.viewerOpenPaths,
                paths,
            ) as Promise<ViewerMediaState | null>,
        step: (delta) =>
            ipcRenderer.invoke(windowIpcChannels.viewerStep, {
                delta,
            }) as Promise<ViewerMediaState | null>,
        onMediaChanged: (listener) => {
            const handler = (_event: IpcRendererEvent, state: ViewerMediaState): void => {
                listener(state)
            }
            ipcRenderer.on('viewer:media-changed', handler)
            return () => {
                ipcRenderer.removeListener('viewer:media-changed', handler)
            }
        },
    },
}

contextBridge.exposeInMainWorld('picturex', api)
