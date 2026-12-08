import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { extname, join, resolve } from 'node:path'

const repoRoot = resolve(import.meta.dirname, '..')
const tokensPath = join(repoRoot, 'packages', 'app-ui', 'src', 'tokens.css')
const css = readFileSync(tokensPath, 'utf8')
const required = [
    '--px-color-brand',
    '--px-color-text-1',
    '--px-color-bg-1',
    '--px-color-border',
    '--px-color-border-strong',
    '--px-color-success-fg',
    '--px-color-warning-fg',
    '--px-color-danger-fg',
    '--px-space-8',
    '--px-radius-8',
    '--px-font-family',
    '--px-titlebar-height',
]
const missing = required.filter((token) => !css.includes(`${token}:`))
const hasDarkTheme = css.includes(":root[data-theme='dark']")

/**
 * 递归收集指定扩展名的文件。
 * @param target 目录
 * @param extensions 允许的扩展名
 * @param files 结果数组
 * @returns 文件列表
 */
function collect(target: string, extensions: Set<string>, files: string[] = []): string[] {
    if (!existsSync(target)) {
        return files
    }
    for (const entry of readdirSync(target, { withFileTypes: true })) {
        const fullPath = join(target, entry.name)
        if (entry.isDirectory()) {
            collect(fullPath, extensions, files)
            continue
        }
        if (statSync(fullPath).isFile() && extensions.has(extname(fullPath).toLowerCase())) {
            files.push(fullPath)
        }
    }
    return files
}

/** 读取自定义属性的定义名。
 * @param source CSS 或 Vue 源码
 * @returns 文件内定义的自定义属性集合
 */
function definitions(source: string): Set<string> {
    return new Set([...source.matchAll(/(--px-[a-z0-9-]+)\s*:/g)].map((match) => match[1] ?? ''))
}

/** Token 源里定义的 Token；未使用检查只针对它们。 */
const sourceTokens = definitions(css)

/** 使用 Token 的源码：渲染层与 UI 包的 Vue / CSS。 */
// 插件渲染层与宿主页面共用同一套视觉契约；插件是独立演进单元，更不能漏检。
const usageRoots = [
    join(repoRoot, 'apps', 'web', 'src'),
    join(repoRoot, 'packages', 'renderer', 'src'),
    join(repoRoot, 'packages', 'app-ui', 'src'),
    join(repoRoot, 'packages', 'app-shell', 'src'),
    join(repoRoot, 'packages', 'plugin-pixiv', 'src', 'renderer'),
    join(repoRoot, 'packages', 'plugin-viewer', 'src', 'renderer'),
]
const usageFiles = usageRoots.flatMap((target) =>
    collect(target, new Set(['.vue', '.css'])).filter((file) => file !== tokensPath),
)

/** 全部可用 Token：Token 源 + 布局层局部定义（如响应式页边距）。 */
const definedTokens = new Set([...sourceTokens])
for (const file of usageFiles) {
    for (const token of definitions(readFileSync(file, 'utf8'))) {
        definedTokens.add(token)
    }
}

const unknownTokens: string[] = []
for (const file of usageFiles) {
    const source = readFileSync(file, 'utf8')
    for (const match of source.matchAll(/var\(\s*(--px-[a-z0-9-]+)/g)) {
        const token = match[1]
        if (token && !definedTokens.has(token)) {
            unknownTokens.push(`${file} 使用了未定义的 Token ${token}`)
        }
    }
}

/** 语义色直接当正文色的写法：对比度不足，必须改用 -fg 挡位。 */
const foregroundViolations: string[] = []
for (const file of usageFiles) {
    const source = readFileSync(file, 'utf8')
    for (const match of source.matchAll(
        /^\s*color:\s*var\(--px-color-(success|warning|danger)\)/gm,
    )) {
        foregroundViolations.push(`${file} 把 --px-color-${match[1] ?? ''} 当作正文色，请改用 -fg`)
    }
}

/**
 * 视觉契约违规：数值必须走 Token，禁止就地写死。
 *
 * 只覆盖已经收敛完毕的四类：层级、实体投影、毛玻璃模糊、低于 11px 的字号。
 * 局部层叠（0–9）属于组件内部顺序，不在拦截范围。
 */
const visualViolations: string[] = []
const visualRules: readonly { pattern: RegExp; message: string }[] = [
    { pattern: /z-index:\s*(\d+)/g, message: '裸 z-index 层级' },
    { pattern: /box-shadow:[^;{}]*rgba?\(/g, message: '裸 box-shadow 投影' },
    {
        pattern: /(?:backdrop-filter|(?<!backdrop-)filter):[^;{}]*blur\(\s*\d/g,
        message: '裸 blur 数值',
    },
    { pattern: /font-size:\s*(?:9|10)px/g, message: '小于 11px 的字号' },
]
for (const file of usageFiles) {
    const source = readFileSync(file, 'utf8')
    for (const rule of visualRules) {
        for (const match of source.matchAll(rule.pattern)) {
            if (match[0].includes('var(--px-z-')) {
                continue
            }
            // 层级只拦粘性层及以上：局部 0–9 是组件内部的堆叠顺序。
            if (rule.pattern.source.startsWith('z-index') && Number(match[1] ?? 0) < 40) {
                continue
            }
            visualViolations.push(
                `${file} 使用了${rule.message}（${match[0].trim()}），请改用对应的 --px-* Token`,
            )
        }
    }
}

const unusedTokens = [...sourceTokens]
    .filter((token) => {
        const used = usageFiles.some((file) => readFileSync(file, 'utf8').includes(`var(${token})`))
        return !used
    })
    .filter((token) => !token.startsWith('--px-glass-'))

if (missing.length > 0 || !hasDarkTheme) {
    console.error('Token 检查失败：')
    for (const token of missing) {
        console.error(`  缺少 ${token}`)
    }
    if (!hasDarkTheme) {
        console.error('  缺少深色主题变量块')
    }
    process.exit(1)
}

if (unknownTokens.length > 0) {
    console.error('Token 检查失败：')
    for (const problem of unknownTokens) {
        console.error(`  ${problem}`)
    }
    process.exit(1)
}

if (foregroundViolations.length > 0) {
    console.error('Token 检查失败：')
    for (const problem of foregroundViolations) {
        console.error(`  ${problem}`)
    }
    process.exit(1)
}

if (visualViolations.length > 0) {
    console.error('Token 检查失败：')
    for (const problem of visualViolations) {
        console.error(`  ${problem}`)
    }
    process.exit(1)
}

if (unusedTokens.length > 0) {
    console.warn(
        `Token 提示：${unusedTokens.length} 个 Token 未被使用（${unusedTokens.slice(0, 6).join(', ')}…）`,
    )
}

console.log(
    `Token 检查通过（${String(sourceTokens.size)} 个源 Token，${String(usageFiles.length)} 个使用文件）。`,
)
