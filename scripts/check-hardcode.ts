/**
 * 硬编码门禁（AST 版，5-7 / 5-9）。
 *
 * 覆盖 `src/renderer` 的全部 `.vue` 与 `.css`（usageRoots）：
 * - 禁止裸十六进制色值与 rgb/rgba 色值；`tokens.css` 是定义源，豁免；
 * - `.vue` 的 script 走 oxc AST，字符串字面量（含无插值模板串）里的
 *   裸色值也算违规——覆盖 JS 对象字面量里的裸值场景；
 * - 模板块用 compiler-sfc 拆出后逐行检查，HTML 注释剥离；
 * - 禁止模板与脚本文本里出现未国际化的中文。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
    collectFiles,
    lineOf,
    parseModule,
    parseVueFile,
    repoRoot,
    stringLiterals,
    type VueFile,
} from './lib/frontend-scan.ts'

/** 渲染层根目录。 */
const rendererRoot = resolve(repoRoot, 'src', 'renderer')
/** Token 定义源：颜色允许在这里出现。 */
const tokensPath = resolve(rendererRoot, 'design-system', 'tokens.css')

const hexColor = /#[0-9a-f]{3,8}\b/i
const functionalColor = /\brgba?\(/i
const cjk = /[\u4e00-\u9fff]/

/** 违规项。 */
const problems: string[] = []

/**
 * 检查一行文本的裸色值。
 *
 * @param file 文件路径
 * @param lineText 行文本
 * @param line 行号
 * @param banHex 是否同时禁十六进制（CSS 与脚本都禁；CSS 旧口径只查 rgb）
 * @returns 无
 */
function checkBareColors(file: string, lineText: string, line: number, banHex: boolean): void {
    if (hexColor.test(lineText) && banHex) {
        problems.push(`${file}:${String(line)} 出现裸十六进制色值`)
    }
    if (functionalColor.test(lineText)) {
        problems.push(`${file}:${String(line)} 出现裸 rgb/rgba 色值`)
    }
}

/**
 * 剥掉 HTML 注释并保留行数。
 *
 * @param text 文本
 * @returns 剥离后的文本
 */
function stripHtmlComments(text: string): string {
    return text.replace(/<!--[\s\S]*?-->/g, (comment) => comment.replaceAll(/[^\n]/g, ''))
}

/**
 * 剥掉 CSS 注释并保留行数（注释内部换行原样保留），行号不漂移。
 *
 * @param text 文本
 * @returns 剥离后的文本
 */
function stripCssComments(text: string): string {
    return text.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replaceAll(/[^\n]/g, ''))
}

const vueFiles = collectFiles(rendererRoot, ['.vue']).sort()
const cssFiles = collectFiles(rendererRoot, ['.css'])
    .filter((file) => file !== tokensPath)
    .sort()

for (const file of vueFiles) {
    let vue: VueFile
    try {
        vue = parseVueFile(file)
    } catch (error) {
        problems.push(
            `${file} SFC 解析失败：${error instanceof Error ? error.message : String(error)}`,
        )
        continue
    }
    // template：逐行查裸色值与未国际化中文。
    if (vue.template !== null) {
        const baseLine = vue.template.startLine - 1
        stripHtmlComments(vue.template.content)
            .split(/\r?\n/)
            .forEach((lineText, index) => {
                const line = baseLine + index + 1
                checkBareColors(file, lineText, line, true)
                if (cjk.test(lineText)) {
                    problems.push(`${file}:${String(line)} 出现未国际化中文文案`)
                }
            })
    }
    // script：AST 字符串字面量查裸色值与未国际化中文。
    if (vue.script !== null) {
        const baseLine = vue.script.startLine - 1
        let parsed
        try {
            parsed = parseModule(vue.script.content)
        } catch (error) {
            problems.push(
                `${file} script 解析失败：${error instanceof Error ? error.message : String(error)}`,
            )
            continue
        }
        for (const hit of stringLiterals(parsed)) {
            const line = lineOf(vue.script.content, hit.start) + baseLine
            if (hexColor.test(hit.value) || functionalColor.test(hit.value)) {
                problems.push(`${file}:${String(line)} 出现裸色值（脚本字符串）`)
            }
            if (cjk.test(hit.value)) {
                problems.push(`${file}:${String(line)} 出现未国际化中文文案`)
            }
        }
    }
    // style：裸色值（hex 一并禁）。
    for (const style of vue.styles) {
        const baseLine = style.startLine - 1
        stripCssComments(style.content)
            .split(/\r?\n/)
            .forEach((lineText, index) => {
                const line = baseLine + index + 1
                checkBareColors(file, lineText, line, true)
            })
    }
}

// 全局样式：同样禁 hex 与 rgb/rgba；tokens.css 是定义源，豁免。
for (const file of cssFiles) {
    const source = readFileSync(file, 'utf8')
    stripCssComments(source)
        .split(/\r?\n/)
        .forEach((lineText, index) => {
            const line = index + 1
            checkBareColors(file, lineText, line, true)
        })
}

if (problems.length > 0) {
    console.error('Hardcode check failed:')
    for (const problem of problems.slice(0, 60)) {
        console.error(`  ${problem}`)
    }
    if (problems.length > 60) {
        console.error(`  ... (total ${String(problems.length)} items)`)
    }
    process.exit(1)
}

console.log(
    `硬编码检查通过（${String(vueFiles.length)} 个 Vue、${String(cssFiles.length)} 个 CSS）。`,
)
