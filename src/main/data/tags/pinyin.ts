import type { TagRow } from './tags'

/**
 * 判断关键词是否包含 ASCII 字母。
 *
 * @param keyword 搜索词
 * @returns 是否含 ASCII 字母
 */
export function hasAsciiLetters(keyword: string): boolean {
    return /[a-z]/i.test(keyword)
}

/**
 * 归一化拼音查询：小写、去空格与分隔符。
 *
 * @param value 原始查询
 * @returns 归一化后的查询
 */
function normalize(value: string): string {
    return value.toLowerCase().replace(/[\s'’·_-]+/g, '')
}

/** 动态加载的 pinyin 函数；按需加载避免把数百 KB 词典拖进启动路径。 */
let pinyinLoader: Promise<(typeof import('pinyin-pro'))['pinyin']> | null = null

/** 标签文本 → 全拼/首字母缓存（上限避免长会话无限增长）。 */
const pinyinCache = new Map<string, { full: string; first: string }>()
const pinyinCacheLimit = 4_000

/**
 * 计算一段文本的全拼与首字母，结果带缓存。
 *
 * @param text 原文
 * @returns 全拼与首字母（已去空白）
 */
async function pinyinOf(text: string): Promise<{ full: string; first: string }> {
    const cached = pinyinCache.get(text)
    if (cached) {
        return cached
    }
    pinyinLoader ??= import('pinyin-pro').then((module) => module.pinyin)
    const pinyin = await pinyinLoader
    const chars = pinyin(text, { toneType: 'none', type: 'array' })
    const initials = pinyin(text, { pattern: 'first', toneType: 'none', type: 'array' })
    const value = {
        full: chars.join('').replace(/\s+/g, ''),
        first: initials.join('').replace(/\s+/g, ''),
    }
    if (pinyinCache.size >= pinyinCacheLimit) {
        const oldest = pinyinCache.keys().next().value
        if (oldest !== undefined) {
            pinyinCache.delete(oldest)
        }
    }
    pinyinCache.set(text, value)
    return value
}

/**
 * 按拼音或首字母匹配标签，返回命中的标签 ID。
 *
 * 复用调用方已经取到的标签列表，避免为拼音查询再执行一遍全库标签聚合；
 * pinyin-pro 按需加载，结果按标签文本缓存。
 *
 * @param tags 当前已聚合的标签列表
 * @param keyword 搜索词
 * @returns 命中的标签 ID
 */
export async function findTagIdsByPinyin(
    tags: readonly TagRow[],
    keyword: string,
): Promise<string[]> {
    const query = normalize(keyword)
    if (query === '') {
        return []
    }
    const lowerKeyword = keyword.toLowerCase()
    const ids: string[] = []
    for (const tag of tags) {
        const text = `${tag.name} ${tag.displayName}`.toLowerCase()
        const { full, first } = await pinyinOf(text)
        if (text.includes(lowerKeyword) || full.includes(query) || first.includes(query)) {
            ids.push(tag.id)
            if (ids.length >= 2000) {
                break
            }
        }
    }
    return ids
}
