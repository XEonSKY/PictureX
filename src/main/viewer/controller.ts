import { statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { BrowserWindow } from 'electron'
import type { IpcMainInvokeEvent, WebContents } from 'electron'
import type { EngineConnectionState, ViewerMedia, ViewerMediaState } from '../../renderer/contracts'
import { signFileUrl } from '../../renderer/contracts/signing'
import { enginePortChannels } from '../../renderer/contracts/window-api'
import { mainLogger } from '../util/logger'
import {
    createViewerMedia,
    isViewerMediaPath,
    isSameViewerPath,
    resolveDropRoute,
    siblingMediaPathsAsync,
    viewerPathKey,
} from './viewer-media'
import { rememberViewerPaths } from './path-registry'

/** 独立查看器窗口的注册表条目：一个窗口只承载一个媒体。 */
export interface ViewerWindowEntry {
    /** 窗口实例 */
    readonly window: BrowserWindow
    /** 当前展示的媒体；主进程是唯一真源 */
    media: ViewerMedia
    /** 同目录同类型媒体列表；翻页在它内部移动 */
    siblings: string[]
    /** 当前媒体在 `siblings` 中的下标 */
    siblingIndex: number
    /**
     * 兄弟列表刷新代次：每次刷新递增，异步结果回来时比对不一致即丢弃，
     * 避免慢目录的旧 readdir 覆盖切换后的新列表（SEC-13）。
     */
    refreshToken: number
}

/**
 * 查看器控制器依赖的宿主能力。
 *
 * 窗口位置、缩放、加固与引擎端口等都由宿主提供，控制器不复制宿主状态。
 */
export interface ViewerHostOptions {
    /** 媒体 URL 共享密钥 */
    readonly mediaSecret: string
    /** 开发模式渲染层地址；生产为 null，改用 app://shell */
    readonly rendererUrl: string | null
    /** 是否 macOS，决定窗口边框样式 */
    readonly isMac: boolean
    /** 解析应用图标路径 */
    readonly resolveAppIconPath: () => string
    /** 读取上次保存的窗口位置 */
    readonly readBounds: () => Electron.Rectangle | null
    /** 记录窗口位置 */
    readonly rememberBounds: (window: BrowserWindow) => void
    /** 把窗口移回可见区域 */
    readonly ensureWindowVisible: (window: BrowserWindow | null) => void
    /** 按设置调整窗口缩放 */
    readonly applyWindowScale: (window: BrowserWindow) => void
    /** 加固窗口 webContents */
    readonly hardenWebContents: (contents: WebContents) => void
    /** 挂载查看器诊断日志 */
    readonly watchDiagnostics: (window: BrowserWindow) => void
    /** 读取当前引擎连接状态 */
    readonly getEngineState: () => EngineConnectionState
    /** 判断窗口是否为主窗口 */
    readonly isMainWindow: (window: BrowserWindow | null) => boolean
    /** 校验 IPC 是否来自受信任的发送方 */
    readonly isTrustedSender: (event: IpcMainInvokeEvent) => boolean
    /** 给某个 webContents 单独开一条引擎端口 */
    readonly deliverEnginePortTo: (contents: WebContents) => void
}

/** 独立查看器控制器。 */
export interface ViewerController {
    /**
     * 判断窗口是否属于查看器。
     *
     * @param windowId 窗口 ID
     * @returns 是查看器窗口时返回 true
     */
    hasWindow(windowId: number): boolean
    /**
     * 按 webContents 找到对应的查看器窗口条目。
     *
     * @param contents 发送方 webContents
     * @returns 查看器窗口条目；主窗口或未知窗口返回 null
     */
    entryFrom(contents: WebContents): ViewerWindowEntry | null
    /**
     * 读取窗口当前展示的媒体快照。
     *
     * @param entry 查看器窗口条目
     * @returns 可发给渲染层的状态
     */
    stateOf(entry: ViewerWindowEntry): ViewerMediaState
    /**
     * 在查看器兄弟列表里前后翻页。
     *
     * @param entry 查看器窗口条目
     * @param delta -1 上一张，1 下一张
     * @returns 翻页后的状态
     */
    step(entry: ViewerWindowEntry, delta: -1 | 1): ViewerMediaState
    /**
     * 处理拖拽投放。
     *
     * @param event IPC 事件
     * @param payload 渲染层提交的路径列表
     * @returns 查看器窗口的新状态；主窗口或无有效文件时返回 null
     */
    drop(event: IpcMainInvokeEvent, payload: unknown): ViewerMediaState | null
    /**
     * 为给定媒体文件各打开一个窗口。
     *
     * @param paths 媒体文件绝对路径列表
     * @returns 无
     */
    openPaths(paths: readonly string[]): void
    /**
     * 处理系统「用本应用打开」的路径。
     *
     * @param paths 媒体文件绝对路径列表
     * @returns 至少打开一个窗口时为 true
     */
    openFromSystem(paths: readonly string[]): boolean
    /**
     * 引擎未就绪时登记等待端口的窗口。
     *
     * @param windowId 窗口 ID
     * @returns 无
     */
    queuePort(windowId: number): void
    /** 引擎就绪后补发等待中的端口。 */
    flushPorts(): void
    /** 取最近一个存活的查看器窗口。 */
    lastWindow(): BrowserWindow | null
    /** 关闭全部查看器窗口，供模块卸载使用。 */
    closeAll(): void
}

/** 查看器预览地址的有效期：12 小时，避免长时间打开后拖动或续播被 403。 */
const mediaTtlMs = 12 * 60 * 60 * 1000

/**
 * 判断路径是否指向一个普通文件。
 *
 * @param filePath 文件绝对路径
 * @returns 是普通文件时返回 true
 */
function statSyncSafe(filePath: string): boolean {
    try {
        return statSync(filePath).isFile()
    } catch {
        return false
    }
}

/**
 * 创建一个独立查看器控制器。
 *
 * 控制器只持有窗口注册表与待投递端口集合，其余能力由宿主注入。
 *
 * @param options 宿主能力
 * @returns 查看器控制器
 */
export function createViewerController(options: ViewerHostOptions): ViewerController {
    const windows = new Map<number, ViewerWindowEntry>()
    const pendingPorts = new Set<number>()
    /** 独立查看器窗口硬上限：单次打开 200 条路径会各开一窗耗尽资源（SEC-08）。 */
    const MAX_VIEWER_WINDOWS = 20

    /**
     * 为一个媒体文件签名预览地址并组装媒体定义。
     *
     * @param filePath 媒体文件绝对路径
     * @returns 媒体定义；不可展示时为 null
     */
    function buildMedia(filePath: string): ViewerMedia | null {
        try {
            const media = createViewerMedia({
                path: filePath,
                url: signFileUrl(options.mediaSecret, filePath, mediaTtlMs),
            })
            if (!media) {
                return null
            }
            try {
                const info = statSync(filePath)
                return { ...media, size: info.size, modifiedAt: info.mtimeMs }
            } catch {
                return media
            }
        } catch {
            return null
        }
    }

    /**
     * 读取窗口当前展示的媒体快照。
     *
     * @param entry 查看器窗口条目
     * @returns 可发给渲染层的状态
     */
    function stateOf(entry: ViewerWindowEntry): ViewerMediaState {
        return {
            media: entry.media,
            siblingCount: Math.max(1, entry.siblings.length),
            siblingIndex: Math.max(0, entry.siblingIndex),
        }
    }

    /**
     * 广播当前媒体给窗口自己。
     *
     * @param entry 查看器窗口条目
     * @returns 本次广播的状态
     */
    function sendState(entry: ViewerWindowEntry): ViewerMediaState {
        const state = stateOf(entry)
        if (!entry.window.isDestroyed()) {
            entry.window.webContents.send('viewer:media-changed', state)
        }
        return state
    }

    /**
     * 异步补全兄弟列表并在就绪后推送最新状态。
     *
     * 开窗先用「仅当前文件」占位立即展示，再后台 `fs.promises.readdir` 算出同目录同类型序列，
     * 完成后经 `viewer:media-changed` 刷新翻页；窗口可能已关闭，故做存活守卫。
     *
     * @param entry 查看器窗口条目
     * @param filePath 当前媒体绝对路径
     * @returns 无
     */
    function refreshSiblings(entry: ViewerWindowEntry, filePath: string): void {
        // 代次递增：慢目录的旧 readdir 晚到时，token 已过期 / 当前媒体已切换，结果必须丢弃（SEC-13）。
        const token = ++entry.refreshToken
        void siblingMediaPathsAsync(filePath)
            .then((siblings) => {
                if (entry.window.isDestroyed()) {
                    return
                }
                if (token !== entry.refreshToken) {
                    return
                }
                if (!isSameViewerPath(entry.media.path, filePath)) {
                    return
                }
                // 兄弟列表里的文件都是用户已经打开过的媒体：登记为合法来源，
                // 之后渲染层用它们调 viewer:open-paths 时不会被判成来路不明。
                rememberViewerPaths(siblings)
                entry.siblings = siblings.length > 0 ? siblings : [filePath]
                entry.siblingIndex = Math.max(
                    0,
                    entry.siblings.findIndex((candidate) => isSameViewerPath(candidate, filePath)),
                )
                sendState(entry)
            })
            .catch(() => {
                // 目录读取异常时保持占位（单张浏览），不阻断查看器。
            })
    }

    /**
     * 在兄弟列表里前后翻页。
     *
     * @param entry 查看器窗口条目
     * @param delta -1 上一张，1 下一张
     * @returns 翻页后的状态
     */
    function step(entry: ViewerWindowEntry, delta: -1 | 1): ViewerMediaState {
        const next = entry.siblingIndex + delta
        const target = entry.siblings[next]
        if (target === undefined) {
            return stateOf(entry)
        }
        const media = buildMedia(target)
        if (!media) {
            return stateOf(entry)
        }
        entry.siblingIndex = next
        entry.media = media
        if (!entry.window.isDestroyed()) {
            entry.window.setTitle(media.name)
        }
        return sendState(entry)
    }

    /**
     * 按 webContents 找到对应的查看器窗口条目。
     *
     * @param contents 发送方 webContents
     * @returns 查看器窗口条目；主窗口或未知窗口返回 null
     */
    function entryFrom(contents: WebContents): ViewerWindowEntry | null {
        const window = BrowserWindow.fromWebContents(contents)
        if (!window) {
            return null
        }
        return windows.get(window.id) ?? null
    }

    /**
     * 按路径查找已经展示该文件的查看器窗口。
     *
     * @param filePath 媒体文件绝对路径
     * @returns 已展示该文件的窗口条目；没有时返回 null
     */
    function findByPath(filePath: string): ViewerWindowEntry | null {
        const key = viewerPathKey(filePath)
        for (const entry of windows.values()) {
            if (viewerPathKey(entry.media.path) === key) {
                return entry
            }
        }
        return null
    }

    /**
     * 把查看器窗口拉到前台。
     *
     * @param entry 查看器窗口条目
     * @returns 无
     */
    function focus(entry: ViewerWindowEntry): void {
        const window = entry.window
        if (window.isDestroyed()) {
            return
        }
        if (window.isMinimized()) {
            window.restore()
        }
        window.show()
        window.focus()
    }

    /**
     * 创建只承载一个媒体的无边框查看器窗口。
     *
     * @param filePath 媒体文件绝对路径
     * @returns 新窗口条目；签名失败时返回 null
     */
    function createWindow(filePath: string): ViewerWindowEntry | null {
        // 达到窗口上限就不再新建，避免批量路径（最多 200 条）各开一窗耗尽资源（SEC-08）。
        if (windows.size >= MAX_VIEWER_WINDOWS) {
            mainLogger.warn('[viewer] 查看器窗口数已达上限，忽略新建', {
                limit: MAX_VIEWER_WINDOWS,
            })
            return null
        }
        const media = buildMedia(filePath)
        if (!media) {
            return null
        }
        const params = new URLSearchParams({
            viewer: '1',
            path: media.path,
            url: media.url,
            name: media.name,
        })
        const savedBounds = options.readBounds()
        const viewer = new BrowserWindow({
            ...(savedBounds ?? { width: 1040, height: 720 }),
            minWidth: 360,
            minHeight: 240,
            show: false,
            title: media.name,
            icon: options.resolveAppIconPath(),
            frame: options.isMac,
            titleBarStyle: options.isMac ? 'hiddenInset' : 'default',
            backgroundColor: '#000000',
            webPreferences: {
                preload: join(__dirname, '../preload/index.js'),
                contextIsolation: true,
                sandbox: true,
                nodeIntegration: false,
                spellcheck: false,
            },
        })
        const entry: ViewerWindowEntry = {
            window: viewer,
            media,
            siblings: [filePath],
            siblingIndex: 0,
            refreshToken: 0,
        }
        windows.set(viewer.id, entry)
        // 兄弟列表后台补全，不阻塞开窗；就绪后经 viewer:media-changed 刷新翻页。
        refreshSiblings(entry, filePath)
        viewer.once('ready-to-show', () => {
            options.applyWindowScale(viewer)
            options.ensureWindowVisible(viewer)
            viewer.show()
        })
        viewer.on('close', () => {
            options.rememberBounds(viewer)
        })
        // 窗口可能在引擎就绪之后才创建：补发一次当前状态，让它立即发起端口握手。
        viewer.webContents.on('did-finish-load', () => {
            if (!viewer.isDestroyed()) {
                viewer.webContents.send(enginePortChannels.state, options.getEngineState())
            }
        })
        // 关闭即释放注册表条目：媒体映射不会随开关窗口无限增长。
        viewer.on('closed', () => {
            windows.delete(viewer.id)
            pendingPorts.delete(viewer.id)
        })
        options.hardenWebContents(viewer.webContents)
        options.watchDiagnostics(viewer)
        const entryUrl = options.rendererUrl
            ? `${options.rendererUrl}?${params.toString()}`
            : `app://shell?${params.toString()}`
        // loadURL 失败必须记日志而非裸 void 丢弃，否则查看器白屏无从定位（SEC-10）。
        void viewer.loadURL(entryUrl).catch((error: unknown) => {
            mainLogger.error('[viewer] 窗口加载失败', {
                url: entryUrl,
                message: error instanceof Error ? error.message : String(error),
            })
        })
        return entry
    }

    /**
     * 打开一个媒体：同一文件已有窗口时聚焦它，否则新建一个查看器窗口。
     *
     * @param filePath 媒体文件绝对路径
     * @returns 无
     */
    function openPath(filePath: string): void {
        const existing = findByPath(filePath)
        if (existing) {
            focus(existing)
            return
        }
        createWindow(filePath)
    }

    /**
     * 为每个媒体文件各开一个查看器窗口。
     *
     * @param paths 媒体文件绝对路径列表
     * @returns 无
     */
    function openPaths(paths: readonly string[]): void {
        for (const filePath of paths) {
            openPath(filePath)
        }
    }

    /**
     * 用投放的文件替换查看器窗口当前展示的媒体。
     *
     * @param entry 查看器窗口条目
     * @param filePath 目标媒体文件绝对路径
     * @returns 更新后的状态
     */
    function replaceMedia(entry: ViewerWindowEntry, filePath: string): ViewerMediaState {
        const owner = findByPath(filePath)
        if (owner && owner !== entry) {
            focus(owner)
            return stateOf(entry)
        }
        if (owner === entry) {
            return stateOf(entry)
        }
        const media = buildMedia(filePath)
        if (!media) {
            return stateOf(entry)
        }
        entry.media = media
        // 先占位保证立即能看这一张，兄弟列表后台补全后再刷新。
        entry.siblings = [filePath]
        entry.siblingIndex = 0
        if (!entry.window.isDestroyed()) {
            entry.window.setTitle(media.name)
        }
        const state = sendState(entry)
        refreshSiblings(entry, filePath)
        return state
    }

    /**
     * 校验渲染层提交的拖拽路径列表。
     *
     * @param payload 渲染层载荷
     * @returns 合法的媒体文件绝对路径列表
     */
    function sanitizePaths(payload: unknown): string[] {
        if (!Array.isArray(payload)) {
            return []
        }
        const seen = new Set<string>()
        const paths: string[] = []
        for (const item of payload) {
            if (typeof item !== 'string' || item.trim() === '') {
                continue
            }
            const filePath = resolve(item)
            if (seen.has(filePath) || !isViewerMediaPath(filePath) || !statSyncSafe(filePath)) {
                continue
            }
            seen.add(filePath)
            paths.push(filePath)
        }
        return paths
    }

    /**
     * 处理拖拽投放。
     *
     * @param event IPC 事件
     * @param payload 渲染层提交的路径列表
     * @returns 查看器窗口的新状态；主窗口或无有效文件时返回 null
     */
    function drop(event: IpcMainInvokeEvent, payload: unknown): ViewerMediaState | null {
        const paths = sanitizePaths(payload)
        if (paths.length === 0) {
            return null
        }
        const senderWindow = BrowserWindow.fromWebContents(event.sender)
        const route = resolveDropRoute(options.isMainWindow(senderWindow) ? 'main' : 'viewer')
        if (route === 'new-windows') {
            openPaths(paths)
            return null
        }
        const entry = senderWindow ? windows.get(senderWindow.id) : undefined
        const target = paths[0]
        if (!entry || target === undefined) {
            return null
        }
        return replaceMedia(entry, target)
    }

    return {
        hasWindow: (windowId) => windows.has(windowId),
        entryFrom,
        stateOf,
        step,
        drop,
        openPaths,
        openFromSystem(paths) {
            const valid = paths.filter(
                (filePath) => isViewerMediaPath(filePath) && statSyncSafe(filePath),
            )
            if (valid.length === 0) {
                return false
            }
            // 系统文件关联是合法来源：登记后再打开。
            rememberViewerPaths(valid)
            openPaths(valid)
            return true
        },
        queuePort: (windowId) => {
            pendingPorts.add(windowId)
        },
        flushPorts() {
            if (pendingPorts.size === 0 || options.getEngineState() !== 'ready') {
                return
            }
            for (const id of [...pendingPorts]) {
                pendingPorts.delete(id)
                const window = windows.get(id)?.window
                if (window && !window.isDestroyed()) {
                    options.deliverEnginePortTo(window.webContents)
                }
            }
        },
        lastWindow() {
            const entries = [...windows.values()]
            const last = entries[entries.length - 1]
            return last && !last.window.isDestroyed() ? last.window : null
        },
        closeAll() {
            for (const entry of [...windows.values()]) {
                if (!entry.window.isDestroyed()) {
                    entry.window.destroy()
                }
            }
            windows.clear()
            pendingPorts.clear()
        },
    }
}
