/**
 * 资产分析完成判定。
 *
 * 图片以持久化的 pHash 为准：缩略图属于可淘汰缓存，缺失时由读取路径按需重建，
 * 不能因为缓存被清理就认为分析未完成；视频没有 pHash，以 540/1200 两档缩略图齐全为准。
 *
 * @param input 资产类型、pHash 与双档缩略图是否就绪
 * @returns 已完成分析时为 true
 */
export function isAnalysisComplete(input: {
    /** 媒体类型 */
    readonly kind: string
    /** 持久化的感知哈希 */
    readonly phash: string | null
    /** 540 与 1200 两档缩略图是否都就绪 */
    readonly hasBothThumbnails: boolean
    /** 文件元数据是否已探测（meta_json 非空且不是默认的 '{}'） */
    readonly hasFileInfo: boolean
}): boolean {
    if (!input.hasFileInfo) {
        return false
    }
    if (input.kind === 'video') {
        return input.hasBothThumbnails
    }
    return input.phash !== null && input.phash !== ''
}
