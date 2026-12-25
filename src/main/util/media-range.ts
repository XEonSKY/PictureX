/** 单段字节区间。 */
export interface ByteRange {
    /** 起始字节（含） */
    start: number
    /** 结束字节（含） */
    end: number
}

/** 缩略图索引条目。 */
export interface ThumbRange {
    /** pack 内偏移 */
    offset: number
    /** 字节长度 */
    length: number
}

/**
 * 解析 Range 请求头。
 *
 * 只支持单段 bytes=start-end 与后缀式 bytes=-length，这也是媒体元素实际会发出的形式。
 *
 * @param header Range 头原文
 * @param size 文件总字节数
 * @returns 起止字节；不可满足或格式非法时返回 null
 */
export function parseRangeHeader(header: string | null, size: number): ByteRange | null {
    if (!header) {
        return null
    }
    // 空文件没有任何可满足的字节区间：后缀式会算出 end = -1，必须在进入计算前拒绝。
    if (!Number.isInteger(size) || size <= 0) {
        return null
    }
    const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
    if (!match) {
        return null
    }
    const [, startText, endText] = match
    if (startText === '' && endText === '') {
        return null
    }
    if (startText === '') {
        const length = Number(endText)
        if (!Number.isInteger(length) || length <= 0) {
            return null
        }
        return { start: Math.max(0, size - length), end: size - 1 }
    }
    const start = Number(startText)
    if (!Number.isInteger(start) || start >= size) {
        return null
    }
    const end = endText === '' ? size - 1 : Math.min(size - 1, Number(endText))
    if (!Number.isInteger(end) || end < start) {
        return null
    }
    return { start, end }
}

/**
 * 校验缩略图索引条目是否落在 pack 文件范围内。
 *
 * 索引来自 SQLite，可能因 pack 重排或数据库损坏而越界；
 * 越界条目会让 alloc 出来的缓冲区读到未初始化内存，必须拒绝。
 *
 * @param range 索引条目
 * @param packSize pack 文件字节数
 * @param maxBytes 单条允许的最大字节数
 * @returns 条目是否有效
 */
export function isValidThumbRange(range: ThumbRange, packSize: number, maxBytes: number): boolean {
    if (!Number.isInteger(range.length) || range.length <= 0 || range.length > maxBytes) {
        return false
    }
    if (!Number.isInteger(range.offset) || range.offset < 0) {
        return false
    }
    return range.offset + range.length <= packSize
}
