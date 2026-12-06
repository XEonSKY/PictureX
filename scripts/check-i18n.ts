/**
 * 文案表一致性检查：中英文键、占位符与重复键。
 *
 * 动态拼接的键无法静态校验，这里只保证两侧键集合与参数占位一致，
 * 避免界面切到英文后出现原始键名或丢掉参数。
 */
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { messages } from '../packages/renderer/src/lib/locale-messages.ts'

const repoRoot = resolve(import.meta.dirname, '..')
const sourcePath = join(repoRoot, 'packages', 'renderer', 'src', 'lib', 'locale-messages.ts')

const zh = messages['zh-CN']
const en = messages['en-US']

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
const source = readFileSync(sourcePath, 'utf8')
for (const locale of ["'zh-CN': {", "'en-US': {"]) {
    const start = source.indexOf(locale)
    if (start < 0) {
        problems.push(`文案表缺少语言块：${locale}`)
        continue
    }
    const nextBlock = locale.startsWith("'zh") ? source.indexOf("'en-US': {", start) : source.length
    const block = source.slice(start, nextBlock)
    const seen = new Set<string>()
    for (const match of block.matchAll(/^\s{8}'([^']+)':/gm)) {
        const key = match[1] ?? ''
        if (seen.has(key)) {
            problems.push(`重复文案键：${key}（${locale}）`)
        }
        seen.add(key)
    }
}

if (problems.length > 0) {
    console.error('文案检查失败：')
    for (const problem of problems) {
        console.error(`  ${problem}`)
    }
    process.exit(1)
}

console.log(`文案检查通过（${String(Object.keys(zh).length)} 条 × 2 语言）。`)
