import { pinyin } from 'pinyin-pro'
import type { AppDatabase } from '../database'
import { listGlobalTags } from './tags'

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

/**
 * 按拼音或首字母匹配标签，返回命中的标签 ID。
 *
 * @param database 应用数据库
 * @param keyword 搜索词
 * @returns 命中的标签 ID；没有拼音命中时返回空数组
 */
export function findTagIdsByPinyin(database: AppDatabase, keyword: string): string[] {
    const query = normalize(keyword)
    if (query === '') {
        return []
    }
    const ids: string[] = []
    for (const tag of listGlobalTags(database)) {
        const text = `${tag.name} ${tag.displayName}`.toLowerCase()
        const chars = pinyin(text, { toneType: 'none', type: 'array' })
        const initials = pinyin(text, { pattern: 'first', toneType: 'none', type: 'array' })
        const full = chars.join('').replace(/\s+/g, '')
        const first = initials.join('').replace(/\s+/g, '')
        if (text.includes(keyword.toLowerCase()) || full.includes(query) || first.includes(query)) {
            ids.push(tag.id)
            if (ids.length >= 2000) {
                break
            }
        }
    }
    return ids
}
