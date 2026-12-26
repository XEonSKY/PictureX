import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { IpcRendererEvent } from 'electron'
// 类型逐个从子模块引入：barrel 的 import type 语句在打包时可能被保留为副作用导入，
// 把整份契约（含 zod）拖进沙箱 preload，preload 体积会从 ~30KB 涨到 ~300KB。
import type { DebugApiStatus } from '../renderer/contracts/schemas'
import type { PictureXApi } from '../renderer/contracts/window-api'
import type { EngineEvent } from '../renderer/contracts/events'
import type { KernelResponse, KernelRequest } from '../renderer/contracts'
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
import type { UpdateInstallResult, UpdateStatus } from '../renderer/contracts/update-api'
import { windowIpcChannels } from '../renderer/contracts/window-ipc-channels'
import { kernelChannels } from '../renderer/contracts/window-api'

/** 待响应请求。 */
interface PendingRequest {
    resolve: (response: KernelResponse<unknown>) => void
    timer: ReturnType<typeof setTimeout>
}

/** 默认请求超时，适用于绝大多数读操作。 */
const requestTimeoutMs = 30_000

/** 长耗时操作的超时上限，覆盖导出、测速、打标与旧库转换。 */
const longRequestTimeoutMs = 10 * 60_000

/**
 * 按路由契约声明的超时语义选择请求超时。
 *
 * 长任务（sharp 转码、全表扫描、缩略图预热、Pixiv 动效转换含框架下载与 ffmpeg）
 * 由路由定义标注，单张图片耗时几十毫秒，整册处理可达数分钟，不能用默认读超时（30 秒）上限；
 * 未标注的路由一律使用默认短超时。
 *
 * @param envelope 请求信封
 * @returns 超时毫秒数
 */
function timeoutFor(envelope: KernelRequest): number {
    return envelope.timeout === 'long' ? longRequestTimeoutMs : requestTimeoutMs
}

const pending = new Map<string, PendingRequest>()
const eventListeners = new Set<(event: EngineEvent) => void>()

/**
 * 创建失败响应。
 * @param message 说明
 * @returns 失败信封
 */
function unavailable(message: string): KernelResponse<unknown> {
    return { ok: false, error: { code: 'UNAVAILABLE', message } }
}

ipcRenderer.on(kernelChannels.event, (_event: IpcRendererEvent, event: EngineEvent) => {
    for (const listener of eventListeners) {
        listener(event)
    }
})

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
        invoke: <T = unknown>(envelope: KernelRequest): Promise<KernelResponse<T>> => {
            return new Promise<KernelResponse<T>>((resolve) => {
                let settled = false
                const finish = (response: KernelResponse<T>): void => {
                    if (settled) {
                        return
                    }
                    settled = true
                    resolve(response)
                }
                const timer = setTimeout(() => {
                    pending.delete(envelope.id)
                    // 超时后告诉主进程中止这次请求：用户重试时不会有两份同样的活儿并行。
                    ipcRenderer.send(kernelChannels.cancel, envelope.id)
                    finish(unavailable('内核响应超时') as KernelResponse<T>)
                }, timeoutFor(envelope))
                pending.set(envelope.id, {
                    resolve: (response) => {
                        clearTimeout(timer)
                        finish(response as KernelResponse<T>)
                    },
                    timer,
                })
                void ipcRenderer
                    .invoke(kernelChannels.invoke, envelope)
                    .then((response: unknown) => {
                        const entry = pending.get(envelope.id)
                        if (entry) {
                            pending.delete(envelope.id)
                            entry.resolve(response as KernelResponse<unknown>)
                        }
                    })
                    .catch((error: unknown) => {
                        const entry = pending.get(envelope.id)
                        if (entry) {
                            pending.delete(envelope.id)
                            entry.resolve(
                                unavailable(
                                    error instanceof Error ? error.message : '内核调用失败',
                                ),
                            )
                        }
                    })
            })
        },
        cancel: (id: string): void => {
            const entry = pending.get(id)
            if (!entry) {
                return
            }
            pending.delete(id)
            clearTimeout(entry.timer)
            // 告诉主进程停掉在途处理：切相册/筛选时旧请求不再占用计算。
            ipcRenderer.send(kernelChannels.cancel, id)
            entry.resolve(unavailable('请求已取消'))
        },
        onEvent: (listener) => {
            eventListeners.add(listener)
            return () => {
                eventListeners.delete(listener)
            }
        },
    },
    updates: {
        getStatus: () =>
            ipcRenderer.invoke(windowIpcChannels.updatesGetStatus) as Promise<UpdateStatus>,
        check: () => ipcRenderer.invoke(windowIpcChannels.updatesCheck) as Promise<UpdateStatus>,
        install: () =>
            ipcRenderer.invoke(windowIpcChannels.updatesInstall) as Promise<UpdateInstallResult>,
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
        logRendererConsole: (entry) => {
            ipcRenderer.send(windowIpcChannels.appRendererLog, entry)
        },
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
        showItemInFolder: (path) =>
            ipcRenderer.invoke(windowIpcChannels.appShowItemInFolder, path) as Promise<void>,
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
