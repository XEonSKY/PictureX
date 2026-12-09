/**
 * 渲染层首屏体积预算检查：gzip 后主包不超过 1.5MB。
 *
 * 桌面端为本地加载，体积只影响首屏解析耗时；当前首屏约 0.8MB，
 * 预算留不到两倍余量，用于拦截误引入超大依赖这类数量级异常。
 *
 * 入口拆成多个 chunk 后，index.html 只直接引用入口脚本；这里沿静态 import
 * 递归收集同目录 chunk，避免只统计入口而漏掉首屏实际加载的共享依赖。
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { gzipSync } from 'node:zlib'

const repoRoot = resolve(import.meta.dirname, '..')
const assetsDir = join(repoRoot, 'dist', 'out', 'desktop', 'renderer', 'assets')
const htmlPath = join(repoRoot, 'dist', 'out', 'desktop', 'renderer', 'index.html')
const budget = 1.5 * 1024 * 1024
/** 预算的人类可读表示，用于日志输出。 */
const budgetLabel = '1.5MB'

if (!existsSync(assetsDir)) {
    console.warn('[bundle] 缺少渲染层产物，跳过预算检查（先执行 bun run build）')
    process.exit(0)
}

const html = existsSync(htmlPath) ? readFileSync(htmlPath, 'utf8') : ''
const entries = new Set<string>()
for (const match of html.matchAll(/<script[^>]+src="([^"]+\.js)"/g)) {
    const src = match[1]
    if (src) {
        entries.add(basename(src))
    }
}

/** 已收集的 chunk 文件名。 */
const referenced = new Set<string>()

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
        return
    }
    referenced.add(name)
    const source = readFileSync(path, 'utf8')
    const pattern = /(?:from\s*|import\s*\(?\s*)(["'])(\.\/[^"']+\.js)\1/g
    for (const match of source.matchAll(pattern)) {
        const relative = match[2]
        if (relative) {
            collect(basename(relative))
        }
    }
}

for (const entry of entries) {
    collect(entry)
}

const files = readdirSync(assetsDir)
    .filter((name) => name.endsWith('.js'))
    .filter((name) => referenced.has(name))
    .map((name) => {
        const path = join(assetsDir, name)
        const raw = statSync(path).size
        const gzip = gzipSync(readFileSync(path)).length
        return { name, raw, gzip }
    })
    .sort((left, right) => right.gzip - left.gzip)

const totalGzip = files.reduce((sum, file) => sum + file.gzip, 0)
for (const file of files) {
    console.log(
        `[bundle] ${file.name} raw=${(file.raw / 1024).toFixed(1)}KB gzip=${(file.gzip / 1024).toFixed(1)}KB`,
    )
}
console.log(`[bundle] total gzip=${(totalGzip / 1024).toFixed(1)}KB budget=${budgetLabel}`)

if (totalGzip > budget) {
    console.error('[bundle] 首屏 JS 超出预算')
    process.exit(1)
}
console.log('[bundle] 首屏体积达标。')
