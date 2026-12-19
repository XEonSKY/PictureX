/**
 * 语言统一门禁：
 *   G1: 禁止非 TypeScript 源文件（.js/.mjs/.cjs/.jsx/.py/.ps1/.sh）
 *   G2: 禁止 scripts/ 中使用 Node 原生类型剥离不支持的语法（enum/namespace/装饰器/参数属性）
 *
 * 运行：node --disable-warning=ExperimentalWarning scripts/check-lang.ts
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { extname, join, resolve } from 'node:path'

const repoRoot = resolve(import.meta.dirname, '..')
const ignoredDirs = new Set(['node_modules', '.git', 'dist', '.dev', '.agents'])
const bannedExtensions = new Set(['.js', '.mjs', '.cjs', '.jsx', '.py', '.ps1', '.sh'])
/** docs 里的 .js 是文档示例，不算源码 */
const allowedInDirs = new Set(['docs'])

/** G1: 递归扫描禁止的文件扩展名。 */
const g1Problems: string[] = []

/**
 * 递归检查文件扩展名。
 *
 * @param dir 目录路径
 */
function scanExtensions(dir: string): void {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) {
            if (ignoredDirs.has(entry.name)) continue
            scanExtensions(full)
            continue
        }
        const ext = extname(entry.name).toLowerCase()
        if (bannedExtensions.has(ext)) {
            // 允许 docs/ 下的 .js 示例文件
            const rel = full.slice(repoRoot.length + 1).replace(/\\/g, '/')
            const topDir = rel.split('/')[0] ?? ''
            if (allowedInDirs.has(topDir)) continue
            g1Problems.push(`禁止的非 TS 源文件: ${rel}`)
        }
    }
}

scanExtensions(repoRoot)

/** G2: 检查 scripts/ 中的 Node 类型剥离不兼容语法。 */
const g2Problems: string[] = []
/** G3: 检查源码中的 UTF-8 替换字符（乱码），防止编码损坏再次入库。 */
const g3Problems: string[] = []
const scriptsDir = join(repoRoot, 'scripts')

/**
 * 递归检查源码是否包含 U+FFFD 替换字符。
 *
 * @param dir 目录
 */
function scanReplacementChars(dir: string): void {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) {
            if (ignoredDirs.has(entry.name)) continue
            scanReplacementChars(full)
            continue
        }
        if (!/\.(?:ts|vue|css)$/.test(entry.name)) continue
        const content = readFileSync(full, 'utf-8')
        if (content.includes('\uFFFD')) {
            g3Problems.push(
                `源码包含 UTF-8 替换字符: ${full.slice(repoRoot.length + 1).replace(/\\/g, '/')}`,
            )
        }
    }
}

for (const dir of ['src', 'scripts', 'test']) {
    const full = join(repoRoot, dir)
    if (existsSync(full)) {
        scanReplacementChars(full)
    }
}

if (existsSync(scriptsDir)) {
    /**
     * 去掉注释与字符串字面量，避免 enum/namespace/装饰器检测命中注释或字符串（BLD-15）。
     *
     * @param source 源码文本
     * @returns 去除注释与字符串后的文本
     */
    function stripCommentsAndStrings(source: string): string {
        return source
            .replace(/\/\*[\s\S]*?\*\//g, ' ')
            .replace(/\/\/[^\n]*/g, ' ')
            .replace(/`(?:\\[\s\S]|[^\\`])*`/g, ' ')
            .replace(/'(?:\\.|[^\\'])*'/g, ' ')
            .replace(/"(?:\\.|[^\\"])*"/g, ' ')
    }

    /**
     * 检测单个文件是否使用了 Node 不支持的语法。
     *
     * @param filePath 文件路径
     */
    function checkScriptSyntax(filePath: string): void {
        if (!filePath.endsWith('.ts')) return
        const content = stripCommentsAndStrings(readFileSync(filePath, 'utf-8'))
        const rel = filePath.slice(repoRoot.length + 1).replace(/\\/g, '/')
        if (/\benum\s+\w+/.test(content)) {
            g2Problems.push(`${rel}: 禁止使用 enum（Node 类型剥离不支持）`)
        }
        if (/\bnamespace\s+\w+\s*\{/.test(content)) {
            g2Problems.push(`${rel}: 禁止使用 namespace（Node 类型剥离不支持）`)
        }
        // 参数属性: ctor(private x: T) 形式
        if (/constructor\s*\([^)]*\b(?:private|public|protected|readonly)\s/.test(content)) {
            g2Problems.push(`${rel}: 禁止使用参数属性（Node 类型剥离不支持）`)
        }
        // 装饰器（@Decorator 在 class 或成员上）：需要 m 标志才能匹配非首行的装饰器（BLD-15）。
        if (/^\s*@\w+/m.test(content) && /\bclass\s/.test(content)) {
            g2Problems.push(`${rel}: 禁止使用装饰器（Node 类型剥离不支持）`)
        }
    }

    /**
     * 递归扫描 scripts 目录。
     *
     * @param dir 目录
     */
    function scanScripts(dir: string): void {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
            const full = join(dir, entry.name)
            if (entry.isDirectory()) {
                scanScripts(full)
            } else if (statSync(full).isFile()) {
                checkScriptSyntax(full)
            }
        }
    }

    scanScripts(scriptsDir)
}

// ─── 汇总 ────────────────────────────────────────────────────────────────────

const allProblems = [...g1Problems, ...g2Problems, ...g3Problems]
if (allProblems.length > 0) {
    console.error('语言统一检查失败：')
    for (const p of allProblems) {
        console.error(`  ${p}`)
    }
    process.exit(1)
}
console.log(
    `语言统一检查通过（G1 文件类型 ${g1Problems.length === 0 ? 'ok' : 'FAIL'}，G2 脚本语法 ${g2Problems.length === 0 ? 'ok' : 'FAIL'}，G3 编码 ${g3Problems.length === 0 ? 'ok' : 'FAIL'}）。`,
)
