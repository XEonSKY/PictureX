import { basename } from 'node:path'
import { parsePixivFilename } from '../../../renderer/contracts'
import type { AppDatabase } from '../../data/database'
import {
    getAlbumExtSignalRevision,
    getAlbumExtRevision,
    getAlbumMatchSignalRevision,
    getAlbumMatchRevision,
    openAlbumStore,
} from '../../data/album/album-store'
import { getAlbumRegistryRevision, listAlbumRecords } from '../../data/album/registry'

/** 本地相册中命中 Pixiv 文件名的一页。 */
export interface LocalPageMatch {
    /** 所在相册 ID */
    readonly albumId: number
    /** 相册内资产序号 */
    readonly seq: number
    /** 文件宽（来自资产扩展表） */
    readonly width: number
    /** 文件高 */
    readonly height: number
}

/** 单册的本地文件名解析结果。 */
interface AlbumLocalState {
    revision: number
    extRevision: number
    pages: readonly (LocalPageMatch & { illustId: string; pageIndex: number })[]
}

/** 每个应用库对应的本地匹配索引。 */
interface LocalMatchState {
    albums: Map<number, AlbumLocalState>
    byIllust: Map<string, Map<number, LocalPageMatch>>
    allPages: number
    /** 上次刷新时的相册登记代次 */
    scannedRegistryRevision: number
    /** 上次刷新时的全局匹配信号 */
    scannedMatchSignal: number
    /** 上次刷新时的全局扩展元数据信号 */
    scannedExtSignal: number
    /** 最近一次扩展元数据扫描开始时间，用于节流 */
    lastExtSweepAt: number
}

const states = new WeakMap<AppDatabase, LocalMatchState>()
/** 本地匹配状态每次重建后的全局代次，供 Pixiv 聚合缓存判断是否需要重算。 */
let localMatchRevision = 0
/** 扩展元数据变化后的重扫最小间隔，避免分析期间每个批次都触发整册重扫。 */
const extRescanIntervalMs = 5_000
const CORE_DATABASE = Symbol('picturex.pixiv.localMatchCore')

/**
 * 读取本地匹配状态的全局代次。
 *
 * @returns 每次整册重扫后递增
 */
export function getLocalMatchRevision(): number {
    return localMatchRevision
}

/**
 * 为 Pixiv 模块的包装连接绑定核心应用库；本地索引始终从核心库的相册记录读取。
 *
 * @param wrapper Pixiv 模块使用的包装连接
 * @param core 核心应用数据库
 * @returns 无
 */
export function bindLocalMatchCore(wrapper: AppDatabase, core: AppDatabase): void {
    ;(wrapper as unknown as Record<symbol, AppDatabase>)[CORE_DATABASE] = core
}

/**
 * 读取核心应用库。
 *
 * @param database 可能是包装连接或核心库
 * @returns 核心应用库
 */
function coreOf(database: AppDatabase): AppDatabase {
    return (
        (database as unknown as Record<symbol, AppDatabase | undefined>)[CORE_DATABASE] ?? database
    )
}

/**
 * 扫描单册相册，解析 Pixiv 文件名。
 *
 * @param core 核心应用库
 * @param albumId 相册 ID
 * @returns 命中的页
 */
function scanAlbumPages(
    core: AppDatabase,
    albumId: number,
): readonly (LocalPageMatch & { illustId: string; pageIndex: number })[] {
    let store: ReturnType<typeof openAlbumStore>
    try {
        store = openAlbumStore(core, albumId)
    } catch {
        return []
    }
    const rows = store
        .prepare(
            `SELECT f.file_id AS file_id, f.storage_key AS storage_key,
                    COALESCE(e.width, 0) AS width, COALESCE(e.height, 0) AS height
             FROM album_files f
             LEFT JOIN album_file_exts e ON e.album_id = f.album_id AND e.file_id = f.file_id
             WHERE f.album_id = ? AND f.deleted_at IS NULL
             ORDER BY f.file_id ASC`,
        )
        .all(albumId) as { file_id: number; storage_key: string; width: number; height: number }[]
    const pages: (LocalPageMatch & { illustId: string; pageIndex: number })[] = []
    for (const row of rows) {
        const filename = basename(String(row.storage_key).replaceAll('\\', '/'))
        const parsed = parsePixivFilename(filename)
        if (!parsed) {
            continue
        }
        pages.push({
            illustId: parsed.illustId,
            pageIndex: parsed.pageIndex,
            albumId,
            seq: Number(row.file_id),
            width: Number(row.width ?? 0),
            height: Number(row.height ?? 0),
        })
    }
    return pages
}

/**
 * 读取本地匹配索引；按每册结构代次增量更新。
 *
 * @param database Pixiv 接口收到的数据库（包装连接或核心库）
 * @returns 索引状态
 */
function localStateOf(database: AppDatabase): LocalMatchState {
    const core = coreOf(database)
    let state = states.get(core)
    if (state === undefined) {
        state = {
            albums: new Map(),
            byIllust: new Map(),
            allPages: 0,
            scannedRegistryRevision: -1,
            scannedMatchSignal: -1,
            scannedExtSignal: -1,
            lastExtSweepAt: 0,
        }
        states.set(core, state)
    }
    const registryRevision = getAlbumRegistryRevision()
    const matchSignal = getAlbumMatchSignalRevision()
    const extSignal = getAlbumExtSignalRevision()
    const now = Date.now()
    // 热路径 O(1) 快速返回：绝大多数 localPagesOf 调用发生在聚合循环里，不能被“查相册列表”拖慢。
    if (
        state.scannedRegistryRevision === registryRevision &&
        state.scannedMatchSignal === matchSignal &&
        (state.scannedExtSignal === extSignal || now - state.lastExtSweepAt < extRescanIntervalMs)
    ) {
        return state
    }
    const albums = listAlbumRecords(core)
    const currentIds = new Set(albums.map((album) => album.album_id))
    let membershipChanged = false
    let extChanged = false
    if (state.scannedRegistryRevision !== registryRevision) {
        for (const albumId of state.albums.keys()) {
            if (!currentIds.has(albumId)) {
                state.albums.delete(albumId)
                membershipChanged = true
            }
        }
        state.scannedRegistryRevision = registryRevision
    }
    for (const album of albums) {
        const revision = getAlbumMatchRevision(album.album_id)
        const extRevision = getAlbumExtRevision(album.album_id)
        const existing = state.albums.get(album.album_id)
        if (
            existing !== undefined &&
            existing.revision === revision &&
            existing.extRevision === extRevision
        ) {
            continue
        }
        if (existing === undefined || existing.revision !== revision) {
            membershipChanged = true
        } else {
            extChanged = true
        }
        state.albums.set(album.album_id, {
            revision,
            extRevision,
            pages: scanAlbumPages(core, album.album_id),
        })
    }
    state.scannedMatchSignal = matchSignal
    state.scannedExtSignal = extSignal
    state.lastExtSweepAt = now
    if (!membershipChanged && !extChanged) {
        return state
    }
    const byIllust = new Map<string, Map<number, LocalPageMatch>>()
    let allPages = 0
    for (const albumState of state.albums.values()) {
        for (const page of albumState.pages) {
            allPages += 1
            let pages = byIllust.get(page.illustId)
            if (pages === undefined) {
                pages = new Map()
                byIllust.set(page.illustId, pages)
            }
            const existing = pages.get(page.pageIndex)
            const candidate: LocalPageMatch = {
                albumId: page.albumId,
                seq: page.seq,
                width: page.width,
                height: page.height,
            }
            // 多份命中：取 album_id 最小、其次 file_id 最小的一份。
            if (
                existing === undefined ||
                candidate.albumId < existing.albumId ||
                (candidate.albumId === existing.albumId && candidate.seq < existing.seq)
            ) {
                pages.set(page.pageIndex, candidate)
            }
        }
    }
    state.byIllust = byIllust
    state.allPages = allPages
    // 只有成员/文件名变化才让下游聚合缓存失效；宽高刷新只更新本地页尺寸，不触发整表重算。
    if (membershipChanged) {
        localMatchRevision += 1
    }
    return state
}

/**
 * 读取某作品本地命中的页（页序号 → 匹配）。
 *
 * @param database 数据库连接
 * @param illustId 作品 ID
 * @returns 页序号到本地资产的映射；没有时为空
 */
export function localPagesOf(
    database: AppDatabase,
    illustId: string,
): ReadonlyMap<number, LocalPageMatch> {
    return localStateOf(database).byIllust.get(illustId) ?? new Map()
}

/**
 * 读取全部带本地文件的 Pixiv 作品 ID。
 *
 * @param database 数据库连接
 * @returns 作品 ID 集合
 */
export function localIllustIds(database: AppDatabase): ReadonlySet<string> {
    return new Set(localStateOf(database).byIllust.keys())
}

/**
 * 读取本地命中的页总数（按去重后的页计）。
 *
 * @param database 数据库连接
 * @returns 页数
 */
export function localPageCount(database: AppDatabase): number {
    return localStateOf(database).allPages
}

/**
 * 按相册内资产查其文件名对应的 Pixiv 作品与页号。
 *
 * @param database 数据库连接
 * @param albumId 相册 ID
 * @param seq 资产序号
 * @returns 作品 ID 与页号；文件名不符合 Pixiv 规则时为 null
 */
export function localPixivOfAsset(
    database: AppDatabase,
    albumId: number,
    seq: number,
): { illustId: string; pageIndex: number } | null {
    const state = localStateOf(database)
    const album = state.albums.get(albumId)
    if (album === undefined) {
        return null
    }
    for (const page of album.pages) {
        if (page.seq === seq) {
            return { illustId: page.illustId, pageIndex: page.pageIndex }
        }
    }
    return null
}
