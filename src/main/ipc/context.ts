import type { BrowserWindow, IpcMainEvent, IpcMainInvokeEvent } from 'electron'
import type {
    DeveloperSettings,
    EngineConnectionState,
    NetworkSettings,
    PictureXWindowState,
} from '../../renderer/contracts'
import type { MediaProtocolHandle } from '../protocols/media'

/**
 * 主进程 IPC 注册所需的实时依赖。
 *
 * 所有可变的窗口、引擎、开发者与媒体状态都通过 getter 或方法读取，
 * 注册模块不复制状态，保证处理器的行为与主进程生命周期一致。
 */
export interface MainIpcContext {
    /** 当前引擎连接状态。 */
    readonly engineState: EngineConnectionState
    /** 媒体 URL 共享密钥。 */
    readonly mediaSecret: string
    /** 媒体协议句柄；尚未注册时为 null。 */
    readonly mediaProtocol: MediaProtocolHandle | null
    /** 当前主窗口。 */
    readonly mainWindow: BrowserWindow | null
    /**
     * 校验 IPC 是否来自受信任的主框架。
     *
     * @param event IPC 事件
     * @returns 是否允许处理
     */
    isTrustedSender(event: IpcMainInvokeEvent): boolean
    /**
     * 输出主进程日志。
     *
     * @param message 消息
     * @param detail 附加信息
     * @returns 无
     */
    log(message: string, detail?: unknown): void
    /**
     * 获取发送方对应的窗口。
     *
     * @param event IPC 事件
     * @returns 窗口或 null
     */
    windowFrom(event: IpcMainInvokeEvent): BrowserWindow | null
    /**
     * 读取窗口状态快照。
     *
     * @param window 目标窗口
     * @returns 窗口状态
     */
    windowStateOf(window: BrowserWindow): PictureXWindowState
    /**
     * 处理渲染层发起的引擎端口握手请求。
     *
     * @param event IPC 事件
     * @returns 无
     */
    handleEnginePortRequest(event: IpcMainEvent): void
    /**
     * 更新「跟随系统缩放」开关。
     *
     * @param value 是否跟随系统
     * @returns 无
     */
    setFollowSystemScale(value: boolean): void
    /**
     * 切换主进程文案语言并重建菜单与托盘。
     *
     * @param language 配置里的语言值
     * @returns 无
     */
    applyMenuLanguage(language: string): void
    /**
     * 更新「关闭到托盘」开关。
     *
     * @param value 是否关闭到托盘
     * @returns 无
     */
    setCloseToTray(value: boolean): void
    /**
     * 判断窗口是否属于查看器。
     *
     * @param windowId 窗口 ID
     * @returns 是查看器窗口时返回 true
     */
    isViewerWindow(windowId: number): boolean
    /**
     * 按「跟随系统缩放」设置调整窗口缩放。
     *
     * @param window 目标窗口
     * @param force 为 true 时即使跟随系统也重置为默认缩放
     * @returns 无
     */
    applyWindowScale(window: BrowserWindow, force?: boolean): void
    /**
     * 按高级视觉开关切换窗口材质与底色。
     *
     * @param window 目标窗口
     * @param advancedVisuals 是否启用高级视觉
     * @returns 无
     */
    applyWindowMaterial(window: BrowserWindow, advancedVisuals: boolean): void
    /**
     * 读取命令行强制覆盖的开发者选项。
     *
     * @returns 开发者选项覆盖值
     */
    getForcedDeveloperSettings(): Partial<DeveloperSettings>
    /**
     * 应用开发者选项：切换 F12 支持并同步调试 API。
     *
     * @param settings 开发者选项
     * @returns 无
     */
    applyDeveloperSettings(settings: DeveloperSettings): void
    /**
     * 解析引擎数据目录。
     *
     * @returns 数据目录绝对路径
     */
    resolveEngineDataDir(): string
    /**
     * 关闭引擎进程：先请求优雅退出，超时后再兜底强杀。
     *
     * @returns 无
     */
    shutdownEngine(): Promise<void>
    /**
     * 启动引擎 utilityProcess，并在就绪握手后建立直连通道。
     *
     * @param dataDir 显式数据目录，缺省按数据目录指针解析
     * @returns 无
     */
    startEngine(dataDir?: string): Promise<void>
    /**
     * 重启引擎并重置熔断计数。
     *
     * @returns 重启完成后的连接状态
     */
    restartEngine(): Promise<EngineConnectionState>
    /**
     * 更新退出标志。
     *
     * @param value 是否正在退出
     * @returns 无
     */
    setQuitting(value: boolean): void
    /**
     * 读取启动阶段持久化的网络设置。
     *
     * @returns 网络设置
     */
    readNetworkSettings(): NetworkSettings
}
