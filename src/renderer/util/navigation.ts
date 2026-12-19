import type { AlbumSummary } from '../contracts'
import { APP_EVENTS, dispatchAppEvent } from './app-events'
import { isPixivView } from '../pixiv/module'

/** 主壳视图键；内置页面与 Pixiv 等内置模块视图。 */
export type ShellView = string

/** 内置视图键。 */
export const builtinViewKeys = [
    'dashboard',
    'albums',
    'tasks',
    'settings',
    'messages',
    'license',
] as const

/** 内置视图键联合。 */
export type BuiltinView = (typeof builtinViewKeys)[number]

/** 导航项。 */
export interface NavItem {
    /** 视图键 */
    readonly key: ShellView
    /** 图标名 */
    readonly icon: string
    /** 标题语言键 */
    readonly labelKey: string
}

/**
 * 内置视图项。
 *
 * 任务页、许可证页、消息页不进侧栏，但仍要是合法视图，
 * 因此保留在数组里，再由下方过滤成真正显示的导航。
 */
export const navItems: readonly NavItem[] = [
    { key: 'dashboard', icon: 'home', labelKey: 'nav.dashboard' },
    { key: 'albums', icon: 'folder', labelKey: 'nav.albums' },
    { key: 'messages', icon: 'message', labelKey: 'nav.messages' },
    { key: 'tasks', icon: 'tasks', labelKey: 'nav.tasks' },
    { key: 'license', icon: 'info', labelKey: 'nav.license' },
    { key: 'settings', icon: 'settings', labelKey: 'nav.settings' },
]

/** 底部固定的导航项（设置）。 */
export const navFooterItems: readonly NavItem[] = navItems.filter((item) => item.key === 'settings')

/** 不进侧栏的视图：任务页由悬浮按钮进入，许可证页从设置进入。 */
const hiddenNavKeys = new Set<ShellView>(['settings', 'tasks', 'license', 'messages'])

/** 除底部固定项与隐藏页之外的主导航项。 */
export const navPrimaryItems: readonly NavItem[] = navItems.filter(
    (item) => !hiddenNavKeys.has(item.key),
)

/**
 * 判断任意字符串是否为合法视图键（宿主内置或 Pixiv 内置视图）。
 *
 * @param value 待判断的值
 * @returns 是否为合法视图键
 */
export function isShellView(value: string): value is ShellView {
    return (builtinViewKeys as readonly string[]).includes(value) || isPixivView(value)
}

/** 主壳视图切换请求事件名。 */
export const NAVIGATE_EVENT = APP_EVENTS.navigate

/** 跨视图打开相册的事件名。 */
export const OPEN_ALBUM_EVENT = APP_EVENTS.openAlbum

/**
 * 待打开的相册。
 *
 * 相册页在其它视图下是卸载的，事件直接派发会丢；这里先存一份，等相册页挂载后取走。
 */
let pendingAlbum: AlbumSummary | null = null

/**
 * 请求打开指定相册（会自动切到相册视图）。
 *
 * @param album 相册摘要
 * @returns 无
 */
function requestOpenAlbum(album: AlbumSummary): void {
    pendingAlbum = album
    requestView('albums')
    dispatchAppEvent(APP_EVENTS.openAlbum, album)
}

/**
 * 取走待打开的相册。
 *
 * @returns 待打开的相册；没有时为 null
 */
export function consumePendingAlbum(): AlbumSummary | null {
    const value = pendingAlbum
    pendingAlbum = null
    return value
}

/** 待定位的资产序号（配合 pendingAlbum 使用）。 */
let pendingAssetSeq: number | null = null

/** 待定位资产所属的相册 ID（按 ID 打开时使用）。 */
let pendingAssetAlbumId: string | null = null

/**
 * 请求打开相册并定位到某个资产。
 *
 * 相册页挂载后先取相册再取序号；序号只在本次跳转有效，用过即清。
 * 既接受相册摘要，也接受相册 ID：按 ID 打开时由相册页自己解析出相册。
 *
 * @param album 相册摘要或相册 ID
 * @param seq 资产序号
 * @returns 无
 */
export function requestOpenAsset(album: AlbumSummary | string, seq: number): void {
    pendingAssetSeq = seq
    if (typeof album === 'string') {
        pendingAssetAlbumId = album
        pendingAlbum = null
        requestView('albums')
        return
    }
    pendingAssetAlbumId = null
    requestOpenAlbum(album)
}

/**
 * 按相册 ID 打开相册（不定位资产）。
 *
 * 相册页未挂载时请求先落进待处理槽，挂载后由 `consumePendingNavigation` 取走；
 * 已挂载时靠同一个事件即时响应，因此两条路径都成立。
 *
 * @param albumId 相册 ID
 * @returns 无
 */
export function requestOpenAlbumById(albumId: string): void {
    pendingAlbum = null
    pendingAssetAlbumId = albumId
    requestView('albums')
    dispatchAppEvent(APP_EVENTS.openAlbum)
}

/**
 * 取走待定位资产所属的相册 ID。
 *
 * @returns 相册 ID；按摘要打开时为 null
 */
export function consumePendingAssetAlbumId(): string | null {
    const value = pendingAssetAlbumId
    pendingAssetAlbumId = null
    return value
}

/**
 * 取走待定位的资产序号。
 *
 * @returns 资产序号；没有时为 null
 */
export function consumePendingAssetSeq(): number | null {
    const value = pendingAssetSeq
    pendingAssetSeq = null
    return value
}

/** 待切换的设置分区。 */
let pendingSettingsCategory: string | null = null

/**
 * 取走待切换的设置分区。
 *
 * @returns 分区标识；没有时为 null
 */
export function consumePendingSettingsCategory(): string | null {
    const value = pendingSettingsCategory
    pendingSettingsCategory = null
    return value
}

/**
 * 请求主壳切换到指定视图。
 *
 * @param view 目标视图
 * @returns 无
 */
export function requestView(view: ShellView): void {
    dispatchAppEvent(APP_EVENTS.navigate, view)
}
