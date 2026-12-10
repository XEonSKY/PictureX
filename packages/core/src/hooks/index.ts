import type { AppDatabase } from '../database/app-db'
import { coreLogger } from '../utils/logger'

/** 资产写入完成事件。 */
export interface AssetWrittenEvent {
    /** 应用数据库 */
    readonly database: AppDatabase
    /** 相册 ID */
    readonly albumId: string
    /** 资产序号 */
    readonly seq: number
    /** 文件名 */
    readonly filename: string
    /** 扩展名，不含点 */
    readonly ext: string
    /** 字节数 */
    readonly size: number
}

/** 相册解除关联事件。 */
export interface AlbumUnlinkedEvent {
    /** 应用数据库 */
    readonly database: AppDatabase
    /** 相册 ID */
    readonly albumId: string
}

/** 相册删除事件。 */
export interface AlbumDeletedEvent {
    /** 应用数据库 */
    readonly database: AppDatabase
    /** 相册 ID */
    readonly albumId: string
}

/** 资产字段变更事件。 */
export interface AssetFieldEvent {
    /** 相册 ID */
    readonly albumId: string
    /** 资产序号 */
    readonly seq: number
    /** 字段名，仅支持 favorite / rating / description */
    readonly field: string
    /** 新值 */
    readonly value: unknown
}

/** 资产移入回收站事件。 */
export interface AssetDeletedEvent {
    /** 相册 ID */
    readonly albumId: string
    /** 资产序号 */
    readonly seq: number
}

/** 资产从回收站恢复事件。 */
export interface AssetRestoredEvent {
    /** 相册 ID */
    readonly albumId: string
    /** 资产序号 */
    readonly seq: number
}

/** 资产被彻底清理事件。 */
export interface AssetPurgedEvent {
    /** 相册 ID */
    readonly albumId: string
    /** 已物理删除的资产序号 */
    readonly seqs: readonly number[]
}

/** 资产标签关联变更事件。 */
export interface AssetTagEvent {
    /** 相册 ID */
    readonly albumId: string
    /** 资产序号 */
    readonly seq: number
    /** 标签 ID */
    readonly tagId: string
    /** 是否保留关联 */
    readonly present: boolean
}

/** 核心事件表。 */
export interface CoreHookMap {
    /** 资产写入完成 */
    'asset.written': AssetWrittenEvent
    /** 资产字段变更 */
    'asset.field': AssetFieldEvent
    /** 资产移入回收站 */
    'asset.deleted': AssetDeletedEvent
    /** 资产从回收站恢复 */
    'asset.restored': AssetRestoredEvent
    /** 资产被彻底清理 */
    'asset.purged': AssetPurgedEvent
    /** 资产标签关联变更 */
    'asset.tag': AssetTagEvent
    /** 相册解除关联 */
    'album.unlinked': AlbumUnlinkedEvent
    /** 相册删除 */
    'album.deleted': AlbumDeletedEvent
}

/** 事件监听器。 */
type Listener<K extends keyof CoreHookMap> = (payload: CoreHookMap[K]) => void

const listeners = new Map<keyof CoreHookMap, Set<Listener<keyof CoreHookMap>>>()

/**
 * 订阅核心事件。
 *
 * @param event 事件名
 * @param listener 监听器
 * @returns 取消订阅函数
 */
export function on<K extends keyof CoreHookMap>(event: K, listener: Listener<K>): () => void {
    const set = listeners.get(event) ?? new Set<Listener<keyof CoreHookMap>>()
    const wrapped = listener as Listener<keyof CoreHookMap>
    set.add(wrapped)
    listeners.set(event, set)
    return () => {
        set.delete(wrapped)
    }
}

/**
 * 派发核心事件。
 *
 * 监听器异常只记录日志，不中断调用方的主流程。
 *
 * @param event 事件名
 * @param payload 事件载荷
 * @returns 无
 */
export function emit<K extends keyof CoreHookMap>(event: K, payload: CoreHookMap[K]): void {
    const set = listeners.get(event)
    if (!set) {
        return
    }
    for (const listener of [...set]) {
        try {
            ;(listener as Listener<K>)(payload)
        } catch (error) {
            coreLogger.error('Core event listener failed', { event: String(event), error })
        }
    }
}
