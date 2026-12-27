import type { PictureXUpdateApi } from './update-api'
import type { DebugApiStatus } from './schemas'
import type { PictureXEngineApi } from './engine-api'

/** 主进程内嵌内核与渲染层通信的 IPC 通道名。 */
export const kernelChannels = {
    /** 请求/响应：直接调用主进程领域命令 */
    invoke: 'kernel:invoke',
    /** 取消在途请求 */
    cancel: 'kernel:cancel',
    /** 主进程广播领域事件 */
    event: 'kernel:event',
} as const

/** 窗口运行状态快照。 */
export interface PictureXWindowState {
    /** 是否最大化 */
    readonly maximized: boolean
    /** 是否最小化 */
    readonly minimized: boolean
    /** 是否处于全屏 */
    readonly fullscreen: boolean
    /** 是否拥有键盘焦点（失焦时标题栏按 Windows 习惯变暗） */
    readonly focused: boolean
}

/** 窗口控制 API。 */
interface PictureXWindowApi {
    /** 最小化当前窗口。 */
    minimize(): Promise<void>
    /** 切换最大化与还原，返回切换后的最大化状态。 */
    toggleMaximize(): Promise<boolean>
    /** 关闭当前窗口。 */
    close(): Promise<void>
    /** 查询当前是否最大化。 */
    isMaximized(): Promise<boolean>
    /**
     * 切换全屏状态。
     *
     * @returns 切换后是否处于全屏
     */
    toggleFullscreen(): Promise<boolean>
    /**
     * 查询当前是否处于全屏。
     *
     * @returns 是否全屏
     */
    isFullscreen(): Promise<boolean>
    /**
     * 订阅最大化状态变化。
     * @param listener 状态变化回调
     * @returns 取消订阅函数
     */
    onMaximizedChange(listener: (maximized: boolean) => void): () => void
    /**
     * 读取当前窗口状态；窗口尚未创建或已销毁时返回 null。
     *
     * @returns 窗口状态快照
     */
    getState(): Promise<PictureXWindowState | null>
    /**
     * 订阅窗口状态变化（最大化、最小化、全屏与焦点）。
     *
     * @param listener 状态变化回调
     * @returns 取消订阅函数
     */
    onStateChange(listener: (state: PictureXWindowState) => void): () => void
}

/** 开发者选项。 */
export interface DeveloperSettings {
    /** 是否启用开发者模式（F12 与 DevTools）。 */
    readonly developerMode: boolean
    /** 本地调试 API 端口；null 表示关闭。 */
    readonly debugApiPort: number | null
}

/** 外观与显示选项。 */
interface AppearanceSettings {
    /** 是否跟随系统显示缩放；关闭后使用 100% 物理像素。 */
    readonly followSystemScale: boolean
    /**
     * 是否启用高级视觉。
     *
     * 开启时窗口使用系统材质（Windows 亚克力 / macOS vibrancy）并把页面底色让成透明，
     * 关闭时回落为不透明深/浅底色。
     */
    readonly advancedVisuals?: boolean
}

/** 启动与窗口行为选项。 */
export interface WindowBehaviorSettings {
    /** 关闭主窗口时隐藏到托盘而不是退出。 */
    readonly closeToTray: boolean
    /** 登录系统后自动启动。 */
    readonly launchAtLogin: boolean
    /** 启动时不显示主窗口。 */
    readonly startMinimized: boolean
}

/** 网络代理选项。 */
export interface NetworkSettings {
    /** 代理模式 */
    readonly proxyMode: 'system' | 'global' | 'none'
    /** 代理协议（三段式：协议 + 地址 + 端口） */
    readonly proxyProtocol: 'http' | 'https' | 'socks5'
    /** 全局代理地址；为空表示未配置 */
    readonly proxyHost: string
    /** 全局代理端口 */
    readonly proxyPort: number
    /** 代理作用范围 */
    readonly proxyScope: 'all' | 'modules'
    /** 按模块启用代理 */
    readonly proxyModules: {
        readonly pixiv: boolean
        readonly updates: boolean
    }
}

/** 系统文件关联打开的请求。 */
export interface OpenFileRequest {
    /** 文件绝对路径。 */
    readonly path: string
    /** 预览 URL（`pxfile://`，带签名）。 */
    readonly url: string
    /** 文件名。 */
    readonly name: string
}

/** 查看器媒体的类型。 */
export type ViewerMediaKind = 'image' | 'video'

/**
 * 独立查看器窗口当前展示的媒体。
 *
 * 一个窗口只承载一个媒体：没有标签页列表，也没有窗口内多个媒体的概念。
 */
export interface ViewerMedia {
    /** 媒体文件绝对路径。 */
    readonly path: string
    /** 预览地址（`pxfile://`，主进程按需签名）。 */
    readonly url: string
    /** 文件名。 */
    readonly name: string
    /** 媒体类型。 */
    readonly kind: ViewerMediaKind
    /** 文件字节数；读取失败时为 null */
    readonly size?: number | null
    /** 最后修改时间（毫秒）；读取失败时为 null */
    readonly modifiedAt?: number | null
}

/** 独立查看器窗口的媒体状态。 */
export interface ViewerMediaState {
    /** 当前展示的媒体；窗口尚未取得信号时为 null。 */
    readonly media: ViewerMedia | null
    /** 同目录同类型媒体的总数；没有兄弟列表时为 1 */
    readonly siblingCount: number
    /** 当前媒体在兄弟列表中的下标（从 0 开始） */
    readonly siblingIndex: number
}

/** 独立查看器窗口 API。 */
interface PictureXViewerApi {
    /**
     * 读取当前窗口展示的媒体。
     *
     * 主窗口没有查看器注册表条目，返回 null。
     *
     * @returns 媒体状态；主窗口返回 null
     */
    getState(): Promise<ViewerMediaState | null>
    /**
     * 把文件路径交给主进程按规则打开。
     *
     * 主窗口调用时每个文件各开一个查看器窗口并返回 null；
     * 查看器窗口调用时用第一个文件替换当前媒体（同路径不重复打开）。
     *
     * @param paths 媒体文件绝对路径
     * @returns 查看器窗口的新状态；主窗口返回 null
     */
    openPaths(paths: readonly string[]): Promise<ViewerMediaState | null>
    /**
     * 在同目录兄弟列表里前后翻页。
     *
     * 主窗口调用返回 null；已到列表两端时返回当前状态（不循环）。
     *
     * @param delta -1 上一张，1 下一张
     * @returns 翻页后的窗口状态
     */
    step(delta: -1 | 1): Promise<ViewerMediaState | null>
    /**
     * 订阅当前媒体的变化。
     *
     * @param listener 状态变化回调
     * @returns 取消订阅函数
     */
    onMediaChanged(listener: (state: ViewerMediaState) => void): () => void
}

/**
 * 拖拽文件句柄。
 *
 * 只声明跨进程传参所需的结构，避免契约包依赖 DOM 的 `File` 类型；
 * 渲染层直接传拖拽事件里的 `File` 即可。
 */
interface PxDragFile {
    /** 文件名。 */
    readonly name: string
}

/** 保存对话框的文件类型过滤器。 */
interface SaveFileFilter {
    /** 过滤器名称，例如「PNG 图片」。 */
    readonly name: string
    /** 允许的扩展名，不带点。 */
    readonly extensions: readonly string[]
}

/** 选择单个文件的请求。 */
export interface PickFileOptions {
    /** 对话框标题。 */
    readonly title?: string
    /** 允许的扩展名，不带点；省略时不过滤。 */
    readonly extensions?: readonly string[]
}

/** 选择保存位置的请求。 */
export interface PickSavePathOptions {
    /** 对话框标题。 */
    readonly title?: string
    /** 默认文件名（只取文件名，不能带目录）。 */
    readonly defaultName?: string
    /** 允许的扩展名，不带点；省略时不过滤。 */
    readonly extensions?: readonly string[]
}

/** 另存为请求：把一个已有媒体文件复制到用户选择的位置。 */
export interface SaveMediaAsRequest {
    /** 源媒体的签名地址（pxasset:// 或 pxfile://）。 */
    readonly sourceUrl: string
    /** 保存对话框的默认文件名。 */
    readonly suggestedName?: string
    /** 文件类型过滤器。 */
    readonly filters?: readonly SaveFileFilter[]
}

/** 写出字节请求：把内存中的内容（例如编辑后的图片）写到磁盘。 */
export interface SaveBytesRequest {
    /** 文件内容。 */
    readonly bytes: Uint8Array
    /** 保存对话框的默认文件名。 */
    readonly suggestedName: string
    /** 文件类型过滤器。 */
    readonly filters?: readonly SaveFileFilter[]
    /** 目标绝对路径；省略时由主进程弹出保存对话框。 */
    readonly targetPath?: string
}

/** 保存结果。 */
export interface SavedFile {
    /** 实际写入的绝对路径。 */
    readonly path: string
}

/** 应用级 API。 */
interface PictureXAppApi {
    /**
     * 把渲染进程控制台输出转发到主进程控制台。
     *
     * 只做单向传递，不等待主进程响应；主进程按级别写入控制台与桌面日志。
     *
     * @param entry 输出级别与序列化后的消息正文
     * @returns 无
     */
    logRendererConsole(entry: {
        /** 输出级别 */
        readonly level: 'debug' | 'info' | 'warn' | 'error'
        /** 已序列化好的消息正文 */
        readonly message: string
    }): void
    /**
     * 订阅系统文件关联打开事件。
     *
     * @param listener 收到媒体文件时回调
     * @returns 取消订阅函数
     */
    onOpenFile(listener: (file: OpenFileRequest) => void): () => void
    /**
     * 订阅托盘等系统入口发起的视图切换。
     *
     * @param listener 收到视图键时回调
     * @returns 取消订阅函数
     */
    onNavigate(listener: (view: string) => void): () => void
    /**
     * 订阅系统从休眠恢复或解锁事件。
     *
     * @param listener 恢复回调
     * @returns 取消订阅函数
     */
    onResume(listener: () => void): () => void
    /**
     * 选择导入源目录。
     *
     * @returns 目录绝对路径；取消返回 null
     */
    pickDirectory(): Promise<string | null>
    /**
     * 选择单个文件。
     *
     * @param options 对话框标题与允许的扩展名（不带点）
     * @returns 文件绝对路径；取消返回 null
     */
    pickFile(options?: PickFileOptions): Promise<string | null>
    /**
     * 选择多个文件。
     *
     * 路径按首次出现去重；用户取消时返回空数组，调用方无需区分取消与空选择。
     *
     * @param options 对话框标题与允许的扩展名（不带点）
     * @returns 文件绝对路径列表；取消返回空数组
     */
    pickFiles(options?: PickFileOptions): Promise<string[]>
    /**
     * 选择保存位置，只返回路径，不写入内容。
     *
     * 供导出这类由引擎直接落盘的大文件使用：渲染层拿到路径后交给引擎，
     * 避免把整份数据读进内存再经 IPC 传回。
     *
     * @param options 对话框标题、默认文件名与允许的扩展名（不带点）
     * @returns 目标绝对路径；取消返回 null
     */
    pickSavePath(options?: PickSavePathOptions): Promise<string | null>
    /**
     * 用系统浏览器完成 Pixiv OAuth PKCE 登录。
     *
     * @returns 授权码与 code_verifier；取消或超时返回 null
     */
    authorizePixiv(): Promise<{ code: string; verifier: string } | null>
    /**
     * 取消正在等待的 Pixiv 授权。
     *
     * @returns 无
     */
    cancelPixivAuthorize(): Promise<void>
    /**
     * 把媒体另存为到用户选择的位置。
     *
     * @param request 源地址与默认文件名
     * @returns 写入结果；用户取消返回 null
     */
    saveMediaAs(request: SaveMediaAsRequest): Promise<SavedFile | null>
    /**
     * 把内存内容写到磁盘，用于保存编辑后的图片。
     *
     * @param request 内容、默认文件名与可选目标路径
     * @returns 写入结果；用户取消返回 null
     */
    saveBytes(request: SaveBytesRequest): Promise<SavedFile | null>
    /**
     * 同步开发者选项到主进程，按需启用 DevTools 快捷键与本地调试 API。
     *
     * @param settings 开发者选项
     * @returns 无
     */
    applyDeveloperSettings(settings: DeveloperSettings): Promise<void>
    /**
     * 同步外观与显示选项到主进程，立即调整窗口缩放。
     *
     * @param settings 外观与显示选项
     * @returns 无
     */
    applyAppearanceSettings(settings: AppearanceSettings): Promise<void>
    /**
     * 切换主进程文案语言，重建应用菜单与托盘。
     *
     * 菜单由主进程渲染，渲染层切语言后必须显式通知，否则英文界面仍是中文菜单。
     *
     * @param language 界面语言
     * @returns 无
     */
    applyLanguage(language: 'zh-CN' | 'en-US'): Promise<void>
    /**
     * 同步网络代理选项到主进程，立即调整会话代理。
     *
     * @param settings 网络代理选项
     * @returns 无
     */
    applyNetworkSettings(settings: NetworkSettings): Promise<void>
    /**
     * 同步启动与窗口行为选项到主进程。
     *
     * @param settings 启动与窗口行为选项
     * @returns 无
     */
    applyWindowSettings(settings: WindowBehaviorSettings): Promise<void>
    /**
     * 在系统文件管理器中打开数据目录。
     *
     * @returns 无
     */
    openDataDirectory(): Promise<void>
    /**
     * 在系统文件管理器中显示文件所在位置并选中该文件。
     *
     * @param path 文件绝对路径
     * @returns 无
     */
    showItemInFolder(path: string): Promise<void>
    /**
     * 订阅整个应用的实时占用推送（CPU 百分比与工作集内存）。
     *
     * 主进程仅在订阅期间定时推送，组件卸载时调用返回的释放函数停止，避免面板不可见时空转。
     *
     * @param listener 收到一次采样的回调
     * @returns 取消订阅函数
     */
    watchMetrics(listener: (sample: { cpuPercent: number; memoryMb: number }) => void): () => void
    /**
     * 选择新的数据目录；用户取消时返回 null。
     *
     * @returns 目标目录绝对路径
     */
    chooseDataDirectory(): Promise<string | null>
    /**
     * 把数据目录迁移到新位置并重启应用。
     *
     * @param targetDir 目标目录绝对路径
     * @returns 无
     */
    migrateDataDirectory(targetDir: string): Promise<void>
    /**
     * 读取本地调试 API 状态。
     *
     * @returns 调试 API 状态
     */
    getDebugApiStatus(): Promise<DebugApiStatus>
    /**
     * 用系统默认程序打开外部链接。
     *
     * @param url 目标链接
     * @returns 无
     */
    openExternal(url: string): Promise<void>
    /**
     * 把带签名的图片媒体地址解码后写入系统剪贴板。
     *
     * 只接受 `pxasset://` 原图地址；签名非法、路径越界或无法解码时拒绝。
     *
     * @param url 带签名的媒体 URL
     * @returns 无
     * @throws 地址非法或图片无法解码时抛出
     */
    copyImage(url: string): Promise<void>
    /**
     * 取拖拽进窗口的文件的真实路径。
     *
     * 渲染层的 `File` 对象在沙箱下不带路径，必须经 preload 的 `webUtils` 解析。
     *
     * @param file 拖拽产生的文件对象
     * @returns 文件绝对路径；非本地文件时返回空字符串
     */
    getPathForFile(file: PxDragFile): string
}

/** 预加载脚本暴露给渲染层的 API。 */
export interface PictureXApi {
    readonly platform: string
    readonly versions: {
        readonly electron: string
        readonly chrome: string
        readonly node: string
    }
    readonly window: PictureXWindowApi
    readonly updates: PictureXUpdateApi
    readonly engine: PictureXEngineApi
    readonly app: PictureXAppApi
    readonly viewer: PictureXViewerApi
}
