import type { TaskStatus } from './schemas'

/** 引擎事件的基础字段。 */
export interface EventBase {
    /** 事件序号，单调递增 */
    readonly seq: number
}

/** 引擎就绪事件。 */
export interface EngineReadyEvent extends EventBase {
    readonly type: 'engine.ready'
    /** 引擎进程 ID */
    readonly pid: number
}

/** 任务进度事件。 */
export interface TaskProgressEvent extends EventBase {
    readonly type: 'task.progress'
    /** 任务 ID */
    readonly taskId: string
    /** 已完成数量 */
    readonly completed: number
    /** 总数量 */
    readonly total: number
    /** 当前处理条目的展示名（作品号或文件名）；未提供时沿用上一次 */
    readonly current?: string | null
}

/** 任务状态事件。 */
export interface TaskStatusEvent extends EventBase {
    readonly type: 'task.status'
    /** 任务 ID */
    readonly taskId: string
    /** 任务状态 */
    readonly status: TaskStatus
}

/**
 * Pixiv 单图缓存阶段。
 *
 * queued 已排队、resolving 解析地址中、fetching 接受字节中、decoding 落盘后等待图片解码、
 * done 已可展示、failed 失败并进入前端失败黑名单。
 */
export type PixivImagePhase = 'queued' | 'resolving' | 'fetching' | 'decoding' | 'done' | 'failed'

/**
 * Pixiv 单图缓存事件：只在状态跃迁时发送，不做高频字节进度。
 *
 * 缩略图与查看器补全随视口持续发生，没有所属任务与整体总数，
 * 因此与 task.progress 分开：后者服务批量补全的整体进度条。
 */
export interface PixivImageEvent extends EventBase {
    readonly type: 'pixiv.image'
    /** 请求方生成的作用域 ID（一次列表渲染、一个查看器实例各一个），避免多面板串线 */
    readonly scope: string
    /** 缓存键；同一 URL 恒等，前端据此做 Map 索引 */
    readonly cacheKey: string
    /** 当前阶段 */
    readonly phase: PixivImagePhase
    /** 0..1 的估算进度；queued 与 resolving 为 null，fetching 按长度估算，无长度时为 null */
    readonly progress: number | null
    /** 已接收字节数；未知时省略 */
    readonly bytesReceived?: number
    /** 响应声明的总字节数；上游未声明时为 null */
    readonly bytesTotal?: number | null
    /** 失败原因（已脱敏，禁止出现完整 URL 查询串与令牌） */
    readonly error?: string
    /** 事件时间戳（毫秒） */
    readonly at: number
}

/** Pixiv 数据域；刷新事件用它告诉渲染层该失效哪一块缓存。 */
export type PixivRefreshScope = 'works' | 'authors' | 'tags' | 'profile' | 'all'

/**
 * Pixiv 本地数据变化事件。
 *
 * 相册解绑、缓存清理等后台动作不会经过任务进度，需要主动通知渲染层重读；
 * 事件不带数据本体，只给作用域，渲染层按自己的资源缓存代次刷新。
 */
export interface PixivRefreshEvent extends EventBase {
    readonly type: 'pixiv.refresh'
    /** 需要失效的数据域 */
    readonly scope: PixivRefreshScope
    /** 触发变化的相册；与相册无关时为 null */
    readonly albumId: string | null
    /** 变化原因，便于调试 */
    readonly reason: string
    /** 事件时间戳（毫秒） */
    readonly at: number
}

/** 插件启用状态变化事件：渲染层据此重新加载或卸载插件。 */
export interface PluginsChangedEvent extends EventBase {
    readonly type: 'plugins.changed'
    /** 事件作用域，固定为渲染层 */
    readonly scope: 'renderer'
    /** 插件标识 */
    readonly pluginId: string
    /** 变化后的启用状态 */
    readonly enabled: boolean
    /** 事件时间戳（毫秒） */
    readonly at: number
}

/** 图库变更类型：资产与相册的写操作广播给其它视图。 */
export type LibraryChangeKind =
    | 'asset.written'
    | 'asset.deleted'
    | 'asset.restored'
    | 'asset.purged'
    | 'asset.field'
    | 'album.deleted'

/**
 * 图库数据变更事件。
 *
 * 事件只带「变了什么」，不带完整数据：渲染层据此失效资源并重读当前视图，
 * 跨窗口与查看器内的操作也能即时反映到主列表与计数。
 */
export interface LibraryChangedEvent extends EventBase {
    readonly type: 'library.changed'
    /** 变更类型 */
    readonly kind: LibraryChangeKind
    /** 相册 ID */
    readonly albumId: string
    /** 涉及的资产序号；相册级变更为空 */
    readonly seqs: readonly number[]
}

/** 引擎崩溃事件。 */
export interface EngineCrashedEvent extends EventBase {
    readonly type: 'engine.crashed'
    /** 退出码，信号退出时为 null */
    readonly code: number | null
}

/** 引擎事件联合。 */
export type EngineEvent =
    | EngineReadyEvent
    | TaskProgressEvent
    | TaskStatusEvent
    | PixivImageEvent
    | PixivRefreshEvent
    | PluginsChangedEvent
    | LibraryChangedEvent
    | EngineCrashedEvent

/** 引擎事件类型名。 */
export type EngineEventType = EngineEvent['type']
