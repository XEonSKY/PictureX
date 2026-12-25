import { pinyin } from 'pinyin-pro'
import type { AppDatabase } from '../database'

/** 一条标签的拼音索引。 */
interface TagPinyinEntry {
    /** 标签 ID */
    readonly id: string
    /** 原文 + 显示名，已转小写 */
    readonly text: string
    /** 全拼，不含声调与空格 */
    readonly full: string
    /** 首字母串 */
    readonly initials: string
}

/** 索引缓存：按数据库实例隔离，签名变化时整体重建。 */
const cache = new WeakMap<AppDatabase, { signature: string; entries: TagPinyinEntry[] }>()

/**
 * 判断关键词是否包含 ASCII 字母（只有这类输入才需要拼音匹配）。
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
 * 读取并缓存全部标签的拼音索引。
 *
 * 标签总数在几千量级，一次全量转换后按签名复用；新增或改名会改变签名，
 * 下次搜索自动重建。
 *
 * @param database 应用数据库
 * @returns 拼音索引条目
 */
function loadIndex(database: AppDatabase): TagPinyinEntry[] {
    const signatureRow = database
        .prepare(
            'SELECT COUNT(*) AS total, COALESCE(MAX(updated_at), 0) AS latest, COALESCE(SUM(updated_at), 0) AS checksum FROM global_tags',
        )
        .get() as { total: number; latest: number; checksum: number }
    const signature = `${String(signatureRow.total)}:${String(signatureRow.latest)}:${String(signatureRow.checksum)}`
    const cached = cache.get(database)
    if (cached?.signature === signature) {
        return cached.entries
    }
    const rows = database
        .prepare('SELECT id, name, display_name FROM global_tags')
        .all() as unknown as { id: string; name: string; display_name: string }[]
    const entries: TagPinyinEntry[] = rows.map((row) => {
        const text = `${row.name} ${row.display_name}`.toLowerCase()
        const chars = pinyin(text, { toneType: 'none', type: 'array' })
        const initials = pinyin(text, { pattern: 'first', toneType: 'none', type: 'array' })
        return {
            id: row.id,
            text,
            full: chars.join('').replace(/\s+/g, ''),
            initials: initials.join('').replace(/\s+/g, ''),
        }
    })
    cache.set(database, { signature, entries })
    return entries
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
    for (const entry of loadIndex(database)) {
        if (
            entry.text.includes(keyword.toLowerCase()) ||
            entry.full.includes(query) ||
            entry.initials.includes(query)
        ) {
            ids.push(entry.id)
            if (ids.length >= 2000) {
                break
            }
        }
    }
    return ids
}
