/**
 * 缩略图签名过期后的原地重签。
 *
 * 不直接修改 props.items 内的对象，改由覆盖表配合修订号触发瓦片重渲染（UI-02）。
 */
import { ref } from 'vue'
import type { AssetSummary } from '../../contracts'
import { getAssetInfo } from '../api/assets'

/** 重签组合式输入。 */
export interface AssetThumbResignOptions {
    /** LOD 选档后的缩略图地址。 */
    readonly srcFor: (item: AssetSummary) => string | null
}

/** 创建缩略图重签组合式。 */
export function useAssetThumbResign(options: AssetThumbResignOptions) {
    /** 进行中的缩略图重签（按资产+旧地址去重），避免同一瓦片并发重签。 */
    const resigningThumbs = new Set<string>()
    /** 重签后的新签名地址覆盖表（albumId:seq → thumbUrl）。 */
    const resignOverrides = new Map<string, string>()
    /** 覆盖表变更计数：在取地址时读取，驱动重签后的一次重渲染。 */
    const resignTick = ref(0)

    /**
     * 取某瓦片的缩略图地址：优先命中重签覆盖表，否则回退 LOD 选档。
     *
     * @param item 资产摘要
     * @returns 缩略图地址或 null
     */
    function tileSrc(item: AssetSummary): string | null {
        void resignTick.value
        return resignOverrides.get(item.albumId + ':' + String(item.seq)) ?? options.srcFor(item)
    }

    /**
     * 缩略图加载失败后重取资产详情，用新签名地址原地更新摘要触发一次重试。
     *
     * @param albumId 资产所属相册 ID
     * @param seq 资产序号
     * @param oldSrc 失败的旧地址
     * @returns 无
     */
    async function onTileResign(albumId: number, seq: number, oldSrc: string): Promise<void> {
        // 只有签名确实过期（或即将过期）才重签。缩略图仍在生成超过协议超时也会让
        // <img> 报错；若此时无条件重签，每次都会拿到新签名并再次请求，形成重试风暴。
        try {
            const expiresAt = Number(new URL(oldSrc).searchParams.get('exp'))
            if (!Number.isFinite(expiresAt) || expiresAt - Date.now() > 60_000) {
                return
            }
        } catch {
            return
        }
        const key = albumId + ':' + String(seq) + ':' + oldSrc
        if (resigningThumbs.has(key)) {
            return
        }
        resigningThumbs.add(key)
        try {
            const info = await getAssetInfo(albumId, seq)
            if (!info.thumbUrl || info.thumbUrl === oldSrc) {
                return
            }
            // 覆盖到新签名地址并触发依赖 resignTick 的瓦片重渲染，不再直接改 props.items 内的对象（UI-02）。
            resignOverrides.set(albumId + ':' + String(seq), info.thumbUrl)
            resignTick.value += 1
        } catch {
            // 重签失败保持既有失败占位，不打断浏览
        } finally {
            resigningThumbs.delete(key)
        }
    }

    return { tileSrc, onTileResign, resignTick }
}
