/**
 * Pixiv 文件名识别规则。
 *
 * 引擎与渲染层共用同一套判定，避免"同步能关联、界面不显示徽标"这类不一致。
 * 只做本地字符串匹配，不访问网络。
 */

/** 带分页后缀的命名，例如 `12345678_p0.jpg`。 */
const pagedPattern = /(?:^|\D)(\d{5,12})_p(\d+)(?:\D|$)/

/** 纯编号命名，例如 `12345678.jpg`、`12345678_ugoira.gif`。 */
const barePattern = /^(\d{5,12})(?:\D|$)/

/** 文件名解析结果。 */
export interface PixivFilenameMatch {
    /** 作品编号 */
    readonly illustId: string
    /** 页序号，无分页后缀时为 0 */
    readonly pageIndex: number
}

/**
 * 从文件名解析 Pixiv 作品编号与页序号。
 *
 * 优先匹配 `_pN` 分页命名，其次匹配行首纯编号；
 * 编号长度限定 5–12 位，避免把日期、时间戳误判为作品编号。
 *
 * @param filename 文件名（可含目录）
 * @returns 解析结果；不符合 Pixiv 命名时返回 null
 */
export function parsePixivFilename(filename: string): PixivFilenameMatch | null {
    const name = filename.trim()
    if (name.length === 0) {
        return null
    }
    const paged = pagedPattern.exec(name)
    const pagedId = paged?.[1]
    if (pagedId) {
        const page = Number.parseInt(paged[2] ?? '0', 10)
        return { illustId: pagedId, pageIndex: Number.isInteger(page) && page > 0 ? page : 0 }
    }
    const bareId = barePattern.exec(name)?.[1]
    return bareId ? { illustId: bareId, pageIndex: 0 } : null
}

/**
 * 从文件名提取 Pixiv 作品编号。
 *
 * @param filename 文件名
 * @returns 作品编号；不是 Pixiv 命名时返回 null
 */
export function extractPixivIllustId(filename: string): string | null {
    return parsePixivFilename(filename)?.illustId ?? null
}

/**
 * 构造 Pixiv 作品页地址。
 *
 * @param illustId 作品编号
 * @returns 作品页链接
 */
export function pixivIllustPageUrl(illustId: string): string {
    return `https://www.pixiv.net/artworks/${illustId}`
}
