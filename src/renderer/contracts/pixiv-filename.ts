/**
 * Pixiv 文件名识别规则。
 *
 * 引擎与渲染层共用同一套判定，避免"同步能关联、界面不显示徽标"这类不一致。
 * 只做本地字符串匹配，不访问网络。规则只接受 Pixiv 下载器产出的命名：
 * `{id}_p{n}.{ext}`、纯编号 `{id}.{ext}`、`{id}_ugoira.gif` 等，
 * 不把以数字开头的哈希文件名或日期前缀文件名当作作品编号。
 */

/** 带分页后缀的命名，例如 `12345678_p0.jpg`、`12345678_p0_master1200.jpg`、`12345678_p0 (1).jpg`。 */
const pagedPattern = /(?:^|[^0-9A-Za-z])(\d{5,12})_p(\d+)(?=_|\.|$|\s*\(\d+\))/

/** 纯编号命名，例如 `12345678.jpg`、`12345678_ugoira.gif`、`12345678_master1200.jpg`、`12345678 (1).jpg`。 */
const barePattern =
    /^(\d{5,12})(?:_(?:ugoira\d*|master\d+|square\d+))?(?:\s*\(\d+\))?(?:\.[0-9A-Za-z]+)?$/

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
 * 只取路径中的文件名部分，优先匹配 `_pN` 分页命名，其次匹配纯编号命名；
 * 编号长度限定 5–12 位，纯编号后只允许 Pixiv 常见后缀与扩展名，
 * 避免把哈希文件名（如 `993721f9a2b2….jpg`）或日期前缀文件名误判为作品编号。
 *
 * @param filename 文件名（可含目录）
 * @returns 解析结果；不符合 Pixiv 命名时返回 null
 */
export function parsePixivFilename(filename: string): PixivFilenameMatch | null {
    const trimmed = filename.trim()
    if (trimmed.length === 0) {
        return null
    }
    const name = trimmed.slice(Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\')) + 1)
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
