/**
 * 文案表一致性检查：中英文键、占位符与重复键。
 *
 * 动态拼接的键无法静态校验，这里只保证两侧键集合与参数占位一致，
 * 避免界面切到英文后出现原始键名或丢掉参数。
 */
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { enUS } from '../src/renderer/util/locale-messages.en-US.ts'
import { zhCN } from '../src/renderer/util/locale-messages.zh-CN.ts'
import { findUnusedLocaleKeys } from './lib/i18n-usage.ts'

const repoRoot = resolve(import.meta.dirname, '..')
const localeDir = join(repoRoot, 'src', 'renderer', 'util')
/** 词条按语言拆文件；重复键逐文件检查。 */
const localeSources = [
    { label: 'zh-CN', path: join(localeDir, 'locale-messages.zh-CN.ts') },
    { label: 'en-US', path: join(localeDir, 'locale-messages.en-US.ts') },
]

const zh = zhCN
const en = enUS

/**
 * 提取文案中的占位参数名。
 * @param text 文案
 * @returns 参数名集合
 */
function placeholders(text: string): Set<string> {
    return new Set([...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1] ?? ''))
}

const problems: string[] = []

for (const key of Object.keys(zh)) {
    if (!(key in en)) {
        problems.push(`英文缺少键：${key}`)
    }
}
for (const key of Object.keys(en)) {
    if (!(key in zh)) {
        problems.push(`中文缺少键：${key}`)
    }
}

for (const key of Object.keys(zh)) {
    const english = en[key]
    if (english === undefined) {
        continue
    }
    const zhParams = [...placeholders(zh[key] ?? '')].sort()
    const enParams = [...placeholders(english)].sort()
    if (zhParams.join(',') !== enParams.join(',')) {
        problems.push(
            `占位参数不一致：${key}（zh: ${zhParams.join(',') || '-'} / en: ${enParams.join(',') || '-'}）`,
        )
    }
    // 语言名称按母语显示是惯例（中文、English），不参与中文残留检查。
    if (!key.startsWith('settings.lang.') && /[\u4e00-\u9fff]/.test(english)) {
        problems.push(`英文文案含中文：${key}`)
    }
}

// 同一语言块内重复键会被后一个静默覆盖，必须静态检查。
for (const { label, path } of localeSources) {
    const source = readFileSync(path, 'utf8')
    const seen = new Set<string>()
    for (const match of source.matchAll(/^\s{4}'([^']+)':/gm)) {
        const key = match[1] ?? ''
        if (seen.has(key)) {
            problems.push(`重复文案键：${key}（${label}）`)
        }
        seen.add(key)
    }
}

// 源码/测试/脚本中零引用的文案键：允许的静态字面量与动态前缀由共享扫描器判断。
for (const key of findUnusedLocaleKeys(repoRoot, Object.keys(zh))) {
    problems.push(`未使用文案键：${key}`)
}

if (problems.length > 0) {
    console.error('i18n copy check failed:')
    for (const problem of problems) {
        console.error(`  ${problem}`)
    }
    process.exit(1)
}

console.log(`i18n copy check passed (${String(Object.keys(zh).length)} keys x 2 locales).`)
