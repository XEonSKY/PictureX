import { getAlbumStoreRevision, getAlbumTagRevision } from '../data/album/album-store'
import { getAlbumRegistryRevision } from '../data/album/registry'

/**
 * 读取主线程写代次令牌。
 *
 * 查询 worker 运行在独立线程，看不到主线程的写入代次；主线程在派发只读查询时把
 * 该令牌随载荷传入，worker 侧缓存按令牌精确失效。令牌覆盖相册登记、相册库结构与
 * 标签写入三类变化，任一代次推进都会使旧令牌失效。
 *
 * @returns 写代次令牌
 */
export function readQueryRevisionToken(): string {
    return `${String(getAlbumRegistryRevision())}|${String(getAlbumStoreRevision())}|${String(getAlbumTagRevision())}`
}
