import type { PixivFillResult, PixivWork } from '@picturex/contracts'
import { buildPath, fillPixivPagesRoute } from '@picturex/contracts'
import { createRequest, requestData } from '@picturex/renderer/lib/api/core'

/**
 * 手动补全相册内 Pixiv 作品的缺页原图。
 *
 * 同步只负责元数据，缺页原图由用户在相册里显式触发；引擎按作品汇总，
 * 只下载本地还没有登记的页，已完整的页计入 skipped。
 *
 * @param albumId 相册 ID
 * @param seqs 只补全这些资产序号对应的作品；省略或为空时补全整个相册
 * @returns 处理的作品数与下载、失败、跳过的页数
 * @throws {EngineRequestError} 引擎返回失败信封时抛出，调用方负责展示可读原因
 */
export async function fillPixivPages(albumId: string, seqs?: number[]): Promise<PixivFillResult> {
    const body = seqs && seqs.length > 0 ? { seqs } : {}
    return requestData<PixivFillResult>(
        createRequest('POST', buildPath(fillPixivPagesRoute, { albumId }), { body }),
    )
}

/**
 * 统计作品在本相册里已登记的页数。
 *
 * 优先按分P 映射里真正有资产序号的页计数；旧缓存还没有映射时退回已缓存的原图地址数，
 * 避免把「有缓存但没映射」的作品误判成全部缺页。
 *
 * @param work 资产视角的本地作品信息
 * @returns 已登记页数
 */
function countLocalPixivPages(work: PixivWork): number {
    const mapped = work.pages.filter((page) => page.seq !== null).length
    return mapped > 0 ? mapped : work.pageUrls.length
}

/**
 * 判断作品是否仍有缺页原图需要补全。
 *
 * @param work 资产视角的本地作品信息
 * @returns 本地页数少于作品总页数时为 true
 */
export function hasMissingPixivPages(work: PixivWork): boolean {
    return work.pageCount > countLocalPixivPages(work)
}
