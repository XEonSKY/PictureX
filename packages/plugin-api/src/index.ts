import type { Component } from 'vue'
import type {
    AlbumSummary,
    AssetSummary,
    EngineEvent,
    PluginManifest,
    Router,
    Settings,
    StorageInfo,
    SystemMessage,
    TaskSummary,
} from '@picturex/contracts'
import type { AppDatabase } from '@picturex/core/db'
import type { TaskCenter } from '@picturex/core/jobs'
import type { PluginDefinition } from '@picturex/runtime'

/** 插件日志接口。 */
export interface PluginLogger {
    /** 调试日志 */
    debug(message: string, meta?: unknown): void
    /** 普通日志 */
    info(message: string, meta?: unknown): void
    /** 警告日志 */
    warn(message: string, meta?: unknown): void
    /** 错误日志 */
    error(message: string, meta?: unknown): void
}

/** 插件自提供系统消息的可选内容。 */
export interface EnginePluginMessageInput {
    /** 分类，默认 system */
    readonly kind?: SystemMessage['kind']
    /** 级别，默认 info */
    readonly level?: SystemMessage['level']
    /** 标题 */
    readonly title: string
    /** 正文 */
    readonly body?: string
    /** 点击后跳转的视图 */
    readonly link?: string | null
}

/** 引擎侧插件上下文。 */
export interface EnginePluginContext {
    /** 数据目录 */
    readonly dataDir: string
    /** 应用数据库 */
    readonly database: AppDatabase
    /** 引擎路由器 */
    readonly router: Router
    /** 任务中心 */
    readonly taskCenter: TaskCenter
    /** 媒体签名密钥 */
    readonly mediaSecret: string
    /** 日志 */
    readonly logger: PluginLogger
    /**
     * 向渲染层推送事件。
     *
     * @param event 引擎事件
     * @returns 无
     */
    emit(event: EngineEvent): void
    /**
     * 登记外部任务类型的重启逻辑。
     *
     * 引擎在恢复中断任务时不认识插件自有任务类型，由插件自行登记。
     *
     * @param type 任务类型
     * @param launcher 重启函数；返回后由任务中心继续跟踪状态
     * @returns 取消登记函数
     */
    registerTaskLauncher(type: string, launcher: (task: TaskSummary) => void): () => void
    /**
     * 可选地写入一条系统消息。
     *
     * 任务终态之外的提示由插件自行提供；调用方应只在确有用户需要知道的结果时使用。
     *
     * @param input 消息内容
     * @returns 写入后的消息
     */
    postMessage(input: EnginePluginMessageInput): SystemMessage
}

/**
 * 外部插件定义。
 *
 * 引擎不 import 任何插件包；组合根构造该定义并交给引擎，
 * 引擎按 `enabled(settings)` 的返回值热装载与卸载。
 */
export interface ExternalEnginePlugin {
    /** 插件标识，全局唯一 */
    readonly id: string
    /** 展示名称 */
    readonly name: string
    /** 功能说明 */
    readonly description?: string
    /** 插件版本 */
    readonly version?: string
    /** 插件 API 版本 */
    readonly apiVersion?: number
    /** 完整 manifest；同时注册插件管理页时提供 */
    readonly manifest?: PluginManifest
    /**
     * 判断当前设置下是否启用。
     *
     * @param settings 当前设置快照
     * @returns 启用时为 true
     */
    enabled(settings: Settings): boolean
    /**
     * 构造 Cordis 插件定义。
     *
     * @param ctx 引擎侧上下文
     * @returns 插件定义
     */
    load(ctx: EnginePluginContext): PluginDefinition | Promise<PluginDefinition>
}

/** 查看器扩展面板上下文。 */
export interface RendererPanelContext {
    /** 相册 ID；独立文件查看器未入库时为 undefined */
    readonly albumId?: string
    /** 资产序号；未入库时为 undefined */
    readonly seq?: number
    /** 资产文件名（含扩展名） */
    readonly filename: string
    /** 资产种类 */
    readonly kind?: string
}

/** 渲染层视图贡献。 */
export interface RendererViewContribution {
    /** 视图键，对应路由与导航标识 */
    readonly key: string
    /** 视图组件 */
    readonly component: Component
    /** 导航标题语言键 */
    readonly labelKey: string
    /** 导航图标名 */
    readonly icon?: string
    /** 自定义导航图标组件；存在时优先于 icon */
    readonly iconComponent?: Component
    /** 导航排序，越小越靠前 */
    readonly order?: number
}

/** 渲染层设置面板贡献。 */
export interface RendererSettingsPanelContribution {
    /** 面板键 */
    readonly key: string
    /** 标题语言键 */
    readonly labelKey: string
    /** 面板组件 */
    readonly component: Component
    /** 所属设置分类键 */
    readonly category: string
    /** 侧栏分组 */
    readonly group?: string
    /** 排序，越小越靠前 */
    readonly order?: number
    /**
     * 判断当前设置下是否显示。
     *
     * @param settings 当前设置快照
     * @returns 显示时为 true
     */
    enabled?(settings: Settings): boolean
}

/** 查看器扩展面板内的一个子页。 */
export interface RendererViewerPanelPageContribution {
    /** 子页键，在同一面板内唯一 */
    readonly key: string
    /** 子页标题语言键 */
    readonly labelKey: string
    /** 排序，越小越靠前 */
    readonly order?: number
}

/** 渲染层查看器面板贡献。 */
export interface RendererViewerPanelContribution {
    /** 面板键 */
    readonly key: string
    /** 面板标题语言键 */
    readonly labelKey: string
    /** 排序 */
    readonly order: number
    /** 面板组件 */
    readonly component: Component
    /**
     * 面板内的多个子页。
     *
     * 省略时面板本身就是信息抽屉里的一个页；
     * 声明后每个子页各占一个滑块页，组件会收到当前的子页键。
     */
    readonly pages?: readonly RendererViewerPanelPageContribution[]
    /**
     * 判断是否对该资产提供面板。
     *
     * @param ctx 资产上下文
     * @returns 提供面板时为 true
     */
    match(ctx: RendererPanelContext): boolean
}

/** 仪表盘统计卡贡献。 */
export interface RendererDashboardStatContribution {
    /** 统计键 */
    readonly key: string
    /** 标题语言键 */
    readonly labelKey: string
    /** 图标名 */
    readonly icon: string
    /** 点击跳转的视图键 */
    readonly view: string
    /** 排序 */
    readonly order?: number
    /**
     * 读取统计数量。
     *
     * @returns 数量
     */
    count(): Promise<number>
    /**
     * 判断当前设置下是否显示。
     *
     * @param settings 当前设置快照
     * @returns 显示时为 true
     */
    enabled?(settings: Settings): boolean
}

/** 仪表盘快捷入口贡献。 */
export interface RendererDashboardShortcutContribution {
    /** 入口键 */
    readonly key: string
    /** 标题语言键 */
    readonly labelKey: string
    /** 说明语言键 */
    readonly hintKey: string
    /** 图标名 */
    readonly icon: string
    /** 目标视图键 */
    readonly view: string
    /** 排序 */
    readonly order?: number
    /**
     * 判断当前设置下是否显示。
     *
     * @param settings 当前设置快照
     * @returns 显示时为 true
     */
    enabled?(settings: Settings): boolean
}

/** 仪表盘存储分段贡献。 */
export interface RendererStorageSegmentContribution {
    /** 分段键 */
    readonly key: string
    /** 标题语言键 */
    readonly labelKey: string
    /** 排序 */
    readonly order?: number
    /**
     * 读取分段字节数。
     *
     * @param info 存储信息
     * @returns 字节数
     */
    bytes(info: StorageInfo): number
}

/** 资产右键菜单贡献。 */
export interface RendererAssetMenuContribution {
    /** 菜单项键 */
    readonly key: string
    /** 文案语言键 */
    readonly labelKey: string
    /** 排序 */
    readonly order?: number
    /**
     * 判断当前资产是否显示该菜单项。
     *
     * @param ctx 相册与资产
     * @returns 显示时为 true
     */
    when(ctx: { album: AlbumSummary | null; asset: AssetSummary }): boolean
    /**
     * 执行菜单动作。
     *
     * @param ctx 相册与资产
     * @returns 无
     */
    run(ctx: { album: AlbumSummary | null; asset: AssetSummary }): void | Promise<void>
}

/** 批量操作贡献。 */
export interface RendererBatchActionContribution {
    /** 操作键 */
    readonly key: string
    /** 文案语言键 */
    readonly labelKey: string
    /** 图标名 */
    readonly icon: string
    /** 排序 */
    readonly order?: number
    /**
     * 判断当前选择是否可用。
     *
     * @param ctx 相册 ID 与选中资产序号
     * @returns 可用时为 true
     */
    available(ctx: { albumId: string; seqs: number[] }): Promise<boolean>
    /**
     * 执行批量操作。
     *
     * @param ctx 相册 ID 与选中资产序号
     * @returns 无
     */
    run(ctx: { albumId: string; seqs: number[] }): Promise<void>
}

/** 资产分组贡献（如多页作品合并）。 */
export interface RendererAssetGroupContribution {
    /** 分组键 */
    readonly key: string
    /** 排序 */
    readonly order?: number
    /**
     * 对资产列表分组。
     *
     * @param items 原始资产
     * @returns 分组后的资产
     */
    group(items: readonly AssetSummary[]): AssetSummary[]
}

/** 相册设置附加分区贡献。 */
export interface RendererAlbumPanelContribution {
    /** 分区键 */
    readonly key: string
    /** 分区标题语言键 */
    readonly labelKey: string
    /** 排序 */
    readonly order?: number
    /** 分区组件 */
    readonly component: Component
    /**
     * 判断该相册是否显示分区。
     *
     * @param album 相册
     * @returns 显示时为 true
     */
    match(album: AlbumSummary): boolean
}

/** 设置页存储分区的附加面板贡献。 */
export interface RendererStoragePanelContribution {
    /** 面板键 */
    readonly key: string
    /** 排序 */
    readonly order?: number
    /** 面板组件 */
    readonly component: Component
}

/** 资产角标贡献。 */
export interface RendererAssetBadgeContribution {
    /** 角标键 */
    readonly key: string
    /** 文案语言键 */
    readonly labelKey: string
    /** 图标名 */
    readonly icon: string
    /** 排序 */
    readonly order?: number
    /**
     * 判断资产是否显示角标。
     *
     * @param asset 资产
     * @returns 显示时为 true
     */
    match(asset: AssetSummary): boolean
}

/** 相册角标贡献。 */
export interface RendererAlbumBadgeContribution {
    /** 角标键 */
    readonly key: string
    /** 文案语言键 */
    readonly labelKey: string
    /** 图标名 */
    readonly icon: string
    /** 排序 */
    readonly order?: number
    /**
     * 判断相册是否显示角标。
     *
     * @param album 相册
     * @returns 显示时为 true
     */
    match(album: AlbumSummary): boolean
}

/** 渲染层插件贡献。 */
export interface RendererPluginContribution {
    /** 插件标识 */
    readonly id: string
    /** 视图 */
    readonly views?: readonly RendererViewContribution[]
    /** 设置面板 */
    readonly settingsPanels?: readonly RendererSettingsPanelContribution[]
    /** 查看器面板 */
    readonly viewerPanels?: readonly RendererViewerPanelContribution[]
    /** 仪表盘统计卡 */
    readonly dashboardStats?: readonly RendererDashboardStatContribution[]
    /** 仪表盘快捷入口 */
    readonly dashboardShortcuts?: readonly RendererDashboardShortcutContribution[]
    /** 仪表盘存储分段 */
    readonly storageSegments?: readonly RendererStorageSegmentContribution[]
    /** 设置页存储分区附加面板 */
    readonly storagePanels?: readonly RendererStoragePanelContribution[]
    /** 资产右键菜单 */
    readonly assetMenuItems?: readonly RendererAssetMenuContribution[]
    /** 批量操作 */
    readonly batchActions?: readonly RendererBatchActionContribution[]
    /** 资产分组 */
    readonly assetGroups?: readonly RendererAssetGroupContribution[]
    /** 相册设置附加分区 */
    readonly albumPanels?: readonly RendererAlbumPanelContribution[]
    /** 资产角标 */
    readonly assetBadges?: readonly RendererAssetBadgeContribution[]
    /** 相册角标 */
    readonly albumBadges?: readonly RendererAlbumBadgeContribution[]
    /** 语言包：语言代码到词条 */
    readonly messages?: Readonly<Record<string, Readonly<Record<string, string>>>>
}
