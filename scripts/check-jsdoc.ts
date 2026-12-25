/**
 * JSDoc 门禁（AST 版）。
 *
 * 规则：每个顶层导出符号必须带「紧邻的中文 JSDoc 块」——
 * 注释与声明之间只允许空白，且注释文本包含中文。检测走 oxc AST：
 * 导出集合来自 ExportNamedDeclaration，注释来自解析器 comments 表，
 * 不再用「24 行窗口里出现过 /\*\*」这类会漏判/误判的启发式。
 *
 * 覆盖范围：`src` 下的 `.ts` 与 `.vue`（script 块）。
 * `.d.ts`、`*.test.ts` 与 script setup 内的非导出代码不参与。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
    adjacentBlockComment,
    collectFiles,
    containsCjk,
    lineOf,
    onlyWhitespaceBetween,
    parseModule,
    parseVueFile,
    repoRoot,
    topLevelExports,
} from './lib/frontend-scan.ts'

const scanRoots = [resolve(repoRoot, 'src')]

/** 违规项。 */
const problems: string[] = []
/** 扫描统计。 */
let exportedCount = 0
let fileCount = 0

/**
 * 检查一段 TS 源码的导出 JSDoc。
 *
 * @param file 文件绝对路径
 * @param content 源码
 * @param offsetBias 源码在宿主文件中的偏移（.vue script 块为块起始，.ts 为 0）
 * @param lineBias 行号偏移
 * @returns 无
 */
function checkSource(file: string, content: string, lineBias: number): void {
    let parsed
    try {
        parsed = parseModule(content)
    } catch (error) {
        problems.push(
            `${file} 语法解析失败：${error instanceof Error ? error.message : String(error)}`,
        )
        return
    }
    const exported = topLevelExports(parsed)
    exportedCount += exported.length
    for (const symbol of exported) {
        const comment = adjacentBlockComment(parsed.comments, symbol.start)
        const adjacent =
            comment !== null && onlyWhitespaceBetween(content, comment.end, symbol.start)
        if (!adjacent) {
            problems.push(
                `${file}:${lineOf(content, symbol.start) + lineBias} 导出 ${symbol.name ?? '<anonymous>'} 缺少紧邻 JSDoc`,
            )
            continue
        }
        if (!containsCjk(comment.value)) {
            problems.push(
                `${file}:${lineOf(content, symbol.start) + lineBias} 导出 ${symbol.name ?? '<anonymous>'} 的 JSDoc 不含中文`,
            )
        }
    }
}

for (const root of scanRoots) {
    for (const file of collectFiles(root, ['.ts'])) {
        if (file.endsWith('.test.ts') || file.endsWith('.d.ts')) {
            continue
        }
        fileCount += 1
        checkSource(file, readFileSync(file, 'utf8'), 0)
    }
    for (const file of collectFiles(root, ['.vue'])) {
        fileCount += 1
        const vue = parseVueFile(file)
        if (vue.script === null) {
            continue
        }
        checkSource(file, vue.script.content, vue.script.startLine - 1)
    }
}

if (problems.length > 0) {
    console.error('JSDoc check failed:')
    for (const problem of problems) {
        console.error(`  ${problem}`)
    }
    process.exit(1)
}

console.log(`JSDoc check passed (${String(fileCount)} files, ${String(exportedCount)} exports).`)
