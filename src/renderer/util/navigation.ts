import type { AlbumSummary } from '../contracts'
import { APP_EVENTS, dispatchAppEvent } from './app-events'
import { isPixivView } from '../pixiv/module'

/** 主壳视图键；内置页面与 Pixiv 等内置模块视图。 */
export type ShellView = string

/** 内置视图键。 */
const builtinViewKeys = ['dashboard', 'albums', 'tasks', 'settings', 'messages', 'license'] as const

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
let pendingAssetAlbumId: number | null = null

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
export function requestOpenAsset(album: AlbumSummary | number, seq: number): void {
    pendingAssetSeq = seq
    if (typeof album === 'number') {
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
export function requestOpenAlbumById(albumId: number): void {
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
export function consumePendingAssetAlbumId(): number | null {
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
