import type { AlbumSummary } from '../contracts'
import type { ShellView } from './navigation'

/**
 * 应用级窗口事件名。
 *
 * 组件之间不再用裸字符串互相通知：事件名与载荷类型都从这里取，
 * 改一次名字或改一次载荷，编译期就能找到所有调用点。
 */
export const APP_EVENTS = {
    /** 系统唤醒或解锁：各页面软刷新，不重建 */
    resume: 'px:resume',
    /** 调试锁切换 */
    debugLock: 'px:debug-lock',
    /** 请求按标签筛选（可带相册） */
    filterTag: 'px:filter-tag',
    /** 切换主壳视图 */
    navigate: 'px:navigate',
    /** 侧边栏点击：目标视图回到自己的首页 */
    navHome: 'px:nav-home',
    /** 打开相册（可带摘要，或仅靠待处理 ID） */
    openAlbum: 'px:open-album',
    /** 相册详情打开/关闭：外壳据此隐藏移动端底栏 */
    albumOpen: 'px:album-open',
    /** 图库数据变更：主列表据此静默刷新 */
    libraryChanged: 'px:library-changed',
} as const

/** 标签筛选载荷。 */
interface FilterTagDetail {
    /** 限定相册；缺省表示图库全局 */
    albumId?: number
    /** 标签 ID */
    tagId: string
    /** 标签名，用于筛选条展示 */
    tagName: string
}

/** 事件名到载荷类型的映射。 */
export interface AppEventDetails {
    'px:resume': undefined
    'px:debug-lock': undefined
    'px:filter-tag': FilterTagDetail
    'px:navigate': ShellView
    'px:nav-home': ShellView
    'px:open-album': AlbumSummary | undefined
    'px:album-open': boolean
    'px:library-changed': {
        /** 变更类型 */
        kind:
            | 'asset.written'
            | 'asset.deleted'
            | 'asset.restored'
            | 'asset.purged'
            | 'asset.field'
            | 'album.deleted'
            | 'album.updated'
        /** 相册 ID */
        albumId: number
    }
}

/**
 * 派发应用级事件。
 *
 * @param type 事件名
 * @param detail 载荷；无载荷事件可省略
 * @returns 无
 */
export function dispatchAppEvent<K extends keyof AppEventDetails>(
    type: K,
    detail?: AppEventDetails[K],
): void {
    window.dispatchEvent(new CustomEvent<AppEventDetails[K]>(type, { detail }))
}

/**
 * 读取应用级事件的载荷。
 *
 * @param event 原生事件
 * @returns 强类型载荷
 */
export function appEventDetail<K extends keyof AppEventDetails>(event: Event): AppEventDetails[K] {
    return (event as CustomEvent<AppEventDetails[K]>).detail
}
