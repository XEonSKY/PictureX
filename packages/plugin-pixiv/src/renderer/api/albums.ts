import type { AlbumSummary } from '@picturex/contracts'
import { buildPath, setAlbumPixivModeRoute } from '@picturex/contracts'
import { createRequest, requestData } from '@picturex/renderer/lib/api/core'

/**
 * 切换相册的 Pixiv 同步模式。
 *
 * @param albumId 相册 ID
 * @param enabled 是否开启
 * @returns 更新后的相册
 */
export function setAlbumPixivMode(albumId: string, enabled: boolean): Promise<AlbumSummary> {
    return requestData<AlbumSummary>(
        createRequest('PATCH', buildPath(setAlbumPixivModeRoute, { albumId }), {
            body: { enabled },
        }),
    )
}
