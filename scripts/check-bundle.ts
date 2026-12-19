/**
 * 渲染层首屏体积预算检查（5-20 增强版）。
 *
 * 预算口径：
 * - 首屏 JS：沿 index.html 的入口 + 静态 import 递归收集（动态 import 不算首屏）；
 * - 首屏 CSS：index.html <link> 引入的样式；
 * - 总 gzip ≤ 1.5MB；单 chunk gzip ≤ 900KB（per-chunk 上限）；
 * - 相对上次记录的基线增幅超过 15% 时告警（不拦截）；
 * - 产物缺失直接失败（不再跳过）——预算检查是发布门禁的一环。
 */
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { gzipSync } from 'node:zlib'

const repoRoot = resolve(import.meta.dirname, '..')
const rendererDir = join(repoRoot, 'dist', 'out', 'desktop', 'renderer')
const assetsDir = join(rendererDir, 'assets')
const htmlPath = join(rendererDir, 'index.html')
/** 基线记录：最近一次通过时的 gzip 总量，用于相对增幅告警。放在 scripts/ 下随仓库版本化（原 .agents/ 被 ignored，CI 上写不进去，BLD-19）。 */
const baselinePath = join(repoRoot, 'scripts', 'bundle-baseline.json')
const budget = 1.5 * 1024 * 1024
/** 预算的人类可读表示，用于日志输出。 */
const budgetLabel = '1.5MB'
/** 单 chunk gzip 上限：拦截「单个 chunk 独大」的结构退化。 */
const chunkBudget = 900 * 1024
/** 相对基线的增幅告警阈值。 */
const growthWarnRatio = 0.15

if (!existsSync(htmlPath) || !existsSync(assetsDir)) {
    console.error('[bundle] 缺少渲染层产物（index.html 或 assets/），先执行 npm run build')
    process.exit(1)
}

const html = readFileSync(htmlPath, 'utf8')
const entries = new Set<string>()
const entryCss = new Set<string>()
for (const match of html.matchAll(/<script[^>]+src="([^"]+\.js)"/g)) {
    const src = match[1]
    if (src) {
        entries.add(basename(src))
    }
}
for (const match of html.matchAll(/<link[^>]+href="([^"]+\.css)"/g)) {
    const href = match[1]
    if (href) {
        entryCss.add(basename(href))
    }
}

/** 已收集的 chunk 文件名。 */
const referenced = new Set<string>()
/** 被引用但产物里不存在的 chunk：静态解析出的依赖缺失应当报错而非静默跳过（BLD-19）。 */
const missingChunks = new Set<string>()

/**
 * 递归收集一个 chunk 及其静态导入的同目录 chunk。
 *
 * @param name chunk 文件名
 * @returns 无
 */
function collect(name: string): void {
    if (referenced.has(name)) {
        return
    }
    const path = join(assetsDir, name)
    if (!existsSync(path)) {
        missingChunks.add(name)
        return
    }
    referenced.add(name)
    const source = readFileSync(path, 'utf8')
    // 只匹配静态导入：`from "./x.js"` 与副作用 `import "./x.js"`；不匹配动态导入 `import("./x.js")`。
    // 动态导入是异步加载，不计入首屏体积。
    const patterns = [/\bfrom\s*(["'])(\.\/[^"']+\.js)\1/g, /\bimport\s*(["'])(\.\/[^"']+\.js)\1/g]
    for (const pattern of patterns) {
        for (const match of source.matchAll(pattern)) {
            const relative = match[2]
            if (relative) {
                collect(basename(relative))
            }
        }
    }
}

for (const entry of entries) {
    collect(entry)
}

const files = readdirSync(assetsDir)
    .filter((name) => name.endsWith('.js') && referenced.has(name))
    .map((name) => {
        const path = join(assetsDir, name)
        const raw = statSync(path).size
        const gzip = gzipSync(readFileSync(path)).length
        return { name, raw, gzip }
    })
    .sort((left, right) => right.gzip - left.gzip)

const cssFiles = [...entryCss].map((name) => {
    const path = join(assetsDir, name)
    return {
        name,
        raw: existsSync(path) ? statSync(path).size : 0,
        gzip: existsSync(path) ? gzipSync(readFileSync(path)).length : 0,
    }
})

const totalJs = files.reduce((sum, file) => sum + file.gzip, 0)
const totalCss = cssFiles.reduce((sum, file) => sum + file.gzip, 0)
const totalGzip = totalJs + totalCss

for (const file of files) {
    console.log(
        `[bundle] ${file.name} raw=${(file.raw / 1024).toFixed(1)}KB gzip=${(file.gzip / 1024).toFixed(1)}KB`,
    )
}
for (const file of cssFiles) {
    console.log(
        `[bundle] ${file.name} raw=${(file.raw / 1024).toFixed(1)}KB gzip=${(file.gzip / 1024).toFixed(1)}KB (css)`,
    )
}
console.log(
    `[bundle] total gzip=${(totalGzip / 1024).toFixed(1)}KB (js ${(totalJs / 1024).toFixed(1)} + css ${(totalCss / 1024).toFixed(1)}) budget=${budgetLabel}`,
)

/** 产物缺失判定：入口或其静态依赖在 assets 里找不到时失败。 */
const missingEntries = [...entries].filter((name) => !existsSync(join(assetsDir, name)))

const problems: string[] = []
for (const name of missingChunks) {
    problems.push(`引用的 chunk 不存在：${name}`)
}
if (missingEntries.length > 0) {
    problems.push(`入口产物缺失：${missingEntries.join(', ')}`)
}
if (totalGzip > budget) {
    problems.push(`首屏 gzip ${(totalGzip / 1024).toFixed(1)}KB 超出预算 ${budgetLabel}`)
}
const oversized = files.filter((file) => file.gzip > chunkBudget)
for (const file of oversized) {
    problems.push(
        `${file.name} 单 chunk gzip ${(file.gzip / 1024).toFixed(1)}KB 超出单包上限 ${String(Math.round(chunkBudget / 1024))}KB`,
    )
}

// 相对基线增幅告警：不拦截，只提示「这次提交让首屏明显变大」。
if (existsSync(baselinePath)) {
    try {
        const baseline = JSON.parse(readFileSync(baselinePath, 'utf8')) as {
            totalGzip?: number
        }
        const previous = baseline.totalGzip
        if (
            typeof previous === 'number' &&
            previous > 0 &&
            totalGzip > previous * (1 + growthWarnRatio)
        ) {
            console.warn(
                `[bundle] 首屏较基线增长 ${(((totalGzip - previous) / previous) * 100).toFixed(1)}%（${(previous / 1024).toFixed(1)}KB → ${(totalGzip / 1024).toFixed(1)}KB），请确认是有意引入`,
            )
        }
    } catch {
        // 基线损坏：跳过比较，下次通过时重写。
    }
}

if (problems.length > 0) {
    console.error('[bundle] 体积预算检查失败：')
    for (const problem of problems) {
        console.error(`  ${problem}`)
    }
    process.exit(1)
}

// 基线只在显式 `--update-baseline` 时更新：构建过程不再改动仓库文件，
// 也避免「每次通过就把基线抬到当前值」导致增幅告警逐次失去意义。
if (process.argv.includes('--update-baseline')) {
    try {
        writeFileSync(
            baselinePath,
            `${JSON.stringify({ totalGzip, js: totalJs, css: totalCss, updated: new Date().toISOString() }, null, 4)}\n`,
        )
        console.log('[bundle] 基线已更新。')
    } catch {
        console.warn('[bundle] 基线写入失败。')
    }
}
console.log('[bundle] 首屏体积达标。')
