import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import {
    collectFiles,
    parseModule,
    parseVueFile,
    repoRoot,
    topLevelExports,
} from './lib/frontend-scan.ts'
import { extname, join } from 'node:path'

// repoRoot 来自 scripts/lib/frontend-scan.ts
const rendererRoots = [join(repoRoot, 'src', 'renderer')]

/** 违规项。 */
const problems: string[] = []

/**
 * 递归收集渲染层源码。
 *
 * @param target 目录
 * @param files 结果数组
 * @returns 源码文件列表
 */
function collect(target: string, files: string[] = []): string[] {
    if (!existsSync(target)) {
        return files
    }
    for (const entry of readdirSync(target, { withFileTypes: true })) {
        const fullPath = join(target, entry.name)
        if (entry.isDirectory()) {
            collect(fullPath, files)
            continue
        }
        if (statSync(fullPath).isFile() && ['.ts', '.vue'].includes(extname(fullPath))) {
            files.push(fullPath)
        }
    }
    return files
}

const files = rendererRoots.flatMap((root) => collect(root))

for (const file of files) {
    const relative = file.slice(repoRoot.length + 1).replaceAll('\\', '/')
    const source = readFileSync(file, 'utf8')
    // 样式里的过场动画也会用 transform；这些规则只看脚本与模板，不看 <style>。
    const logic = source.replace(/<style[\s\S]*?<\/style>/g, '')

    // R1：components 不得依赖 views；util 不得依赖 components。
    // 例外：pixiv 功能模块内部的 lib→components 为既有结构，暂豁免。
    if (relative.includes('/components/') && /from '\.\.\/views\//.test(source)) {
        problems.push(`${relative}：components 依赖了 views`)
    }
    const isFeatureModule = /\/pixiv\/lib\//.test(relative)

    // R2（AST 版）：领域类型与函数不得从 .vue 导出。走 compiler-sfc 拆 script
    // + oxc 顶层导出，覆盖 script setup 与普通 script，不再靠整文件正则。
    if (file.endsWith('.vue')) {
        const vue = parseVueFile(file)
        if (vue.script !== null) {
            try {
                const parsed = parseModule(vue.script.content)
                for (const symbol of topLevelExports(parsed)) {
                    problems.push(
                        `${relative}：.vue 文件导出了领域符号（${symbol.name ?? '<anonymous>'}）`,
                    )
                }
            } catch (error) {
                problems.push(
                    `${relative} script 解析失败：${error instanceof Error ? error.message : String(error)}`,
                )
            }
        }
    }
    if (
        relative.includes('/util/') &&
        !isFeatureModule &&
        /from '\.\.\/components\//.test(source)
    ) {
        problems.push(`${relative}：util 依赖了 components`)
    }

    // R3：查看器舞台状态只在 surface.ts 里声明。
    if (/const panX = ref/.test(logic) && !relative.endsWith('util/viewer/surface.ts')) {
        problems.push(`${relative}：重复声明了查看器平移状态`)
    }

    // R4：查看器 transform 写入只允许 surface.ts。
    // 网格虚拟化会用 translate3d 摆瓦片，那是布局不是缩放；只拦「平移 + 缩放」的查看器变换。
    if (
        /translate3d\([^\n]*\bscale\(/.test(logic) &&
        !relative.endsWith('util/viewer/surface.ts')
    ) {
        problems.push(`${relative}：绕开了 surface.ts 直接写缩放变换`)
    }
}

/**
 * 递归收集 TypeScript 源码，跳过测试与声明文件。
 *
 * @param target 目录
 * @param files 结果数组
 * @returns 源码文件列表
 */
function collectTs(target: string, files: string[] = []): string[] {
    if (!existsSync(target)) {
        return files
    }
    for (const entry of readdirSync(target, { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name === 'test' || entry.name === 'dist') {
            continue
        }
        const fullPath = join(target, entry.name)
        if (entry.isDirectory()) {
            collectTs(fullPath, files)
            continue
        }
        if (
            statSync(fullPath).isFile() &&
            extname(fullPath) === '.ts' &&
            !fullPath.endsWith('.d.ts') &&
            !fullPath.endsWith('.test.ts')
        ) {
            files.push(fullPath)
        }
    }
    return files
}

/**
 * 跳过字符串、注释与模板字面量，找到与起始定界符匹配的结束位置。
 *
 * @param source 源码
 * @param start 起始定界符下标
 * @param open 起始字符
 * @param close 结束字符
 * @returns 结束定界符之后的下标；未闭合时返回源码长度
 */
function matchDelimiter(source: string, start: number, open: string, close: string): number {
    let depth = 0
    let mode: 'code' | 'line' | 'block' | 'single' | 'double' | 'template' = 'code'
    for (let index = start; index < source.length; index += 1) {
        const char = source[index]
        const next = source[index + 1]
        if (mode === 'line') {
            if (char === '\n') {
                mode = 'code'
            }
            continue
        }
        if (mode === 'block') {
            if (char === '*' && next === '/') {
                mode = 'code'
                index += 1
            }
            continue
        }
        if (mode === 'single' || mode === 'double' || mode === 'template') {
            if (char === '\\') {
                index += 1
                continue
            }
            if (
                (mode === 'single' && char === "'") ||
                (mode === 'double' && char === '"') ||
                (mode === 'template' && char === '`')
            ) {
                mode = 'code'
            }
            continue
        }
        if (char === '/' && next === '/') {
            mode = 'line'
            index += 1
            continue
        }
        if (char === '/' && next === '*') {
            mode = 'block'
            index += 1
            continue
        }
        if (char === "'") {
            mode = 'single'
            continue
        }
        if (char === '"') {
            mode = 'double'
            continue
        }
        if (char === '`') {
            mode = 'template'
            continue
        }
        if (char === open) {
            depth += 1
            continue
        }
        if (char === close) {
            depth -= 1
            if (depth === 0) {
                return index + 1
            }
        }
    }
    return source.length
}

/** 提取出的函数。 */
interface ExtractedFunction {
    /** 函数名 */
    readonly name: string
    /** 函数体文本（含花括号） */
    readonly body: string
}

/** 函数声明起始。 */
const functionPattern = /\b(?:export\s+)?(?:async\s+)?function\s+([A-Za-z0-9_$]+)\s*\(/g

/** 常量箭头函数起始。 */
const arrowPattern =
    /\b(?:export\s+)?const\s+([A-Za-z0-9_$]+)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z0-9_$]+)\s*(?::[^=]+)?=>\s*\{/g

/**
 * 从源码中提取函数声明与常量箭头函数。
 *
 * 不依赖 TypeScript 编译器 API：TypeScript 7 改为原生实现后不再暴露旧 AST API，
 * 复用手检只需要函数体文本，保持轻量扫描即可。
 *
 * @param source 源码
 * @returns 函数列表
 */
function extractFunctions(source: string): ExtractedFunction[] {
    const result: ExtractedFunction[] = []
    for (const pattern of [functionPattern, arrowPattern]) {
        pattern.lastIndex = 0
        let match: RegExpExecArray | null
        while ((match = pattern.exec(source)) !== null) {
            const name = match[1] ?? '<anonymous>'
            let bodyStart = match.index + match[0].length - 1
            if (pattern === functionPattern) {
                const paramsEnd = matchDelimiter(source, bodyStart, '(', ')')
                bodyStart = source.indexOf('{', paramsEnd)
            }
            if (bodyStart < 0) {
                continue
            }
            const bodyEnd = matchDelimiter(source, bodyStart, '{', '}')
            result.push({ name, body: source.slice(bodyStart, bodyEnd) })
        }
    }
    return result
}

/** 工具函数最小重复判定：至少 6 行且归一化后 160 字符。 */
const minReuseBodyLength = 160
const minReuseBodyLines = 6

/** 函数体指纹 → 出现位置。 */
const functionBodies = new Map<string, { name: string; file: string }[]>()

for (const file of collectTs(join(repoRoot, 'src'))) {
    scanTsFile(file)
}
// 覆盖 .vue 的 script 块：组件内的重复实现同样登记。
let vueScriptCount = 0
for (const file of collectFiles(join(repoRoot, 'src'), ['.vue'])) {
    const vue = parseVueFile(file)
    if (vue.script === null) {
        continue
    }
    vueScriptCount += 1
    for (const { name, body } of extractFunctions(vue.script.content)) {
        const normalized = body.replace(/\s+/g, ' ').trim()
        if (normalized.length < minReuseBodyLength || body.split('\n').length < minReuseBodyLines) {
            continue
        }
        const occurrences = functionBodies.get(normalized) ?? []
        occurrences.push({ name, file: file.slice(repoRoot.length + 1).replaceAll('\\', '/') })
        functionBodies.set(normalized, occurrences)
    }
}

/**
 * 扫描单个 TS 文件并登记函数体指纹。
 *
 * @param file 文件绝对路径
 * @returns 无
 */
function scanTsFile(file: string): void {
    const text = readFileSync(file, 'utf8')
    for (const { name, body } of extractFunctions(text)) {
        const normalized = body.replace(/\s+/g, ' ').trim()
        if (normalized.length < minReuseBodyLength || body.split('\n').length < minReuseBodyLines) {
            continue
        }
        const relative = file.slice(repoRoot.length + 1).replaceAll('\\', '/')
        const occurrences = functionBodies.get(normalized) ?? []
        occurrences.push({ name, file: relative })
        functionBodies.set(normalized, occurrences)
    }
}

for (const occurrences of functionBodies.values()) {
    // 同一文件里的重载/包装是刻意写法；只拦跨文件复制。
    const files = new Set(occurrences.map((occurrence) => occurrence.file))
    if (files.size < 2) {
        continue
    }
    const names = [...new Set(occurrences.map((occurrence) => occurrence.name))].join('、')
    problems.push(`TS 工具函数重复（${names}）：${[...files].join('、')}`)
}

if (problems.length > 0) {
    console.error('复用手检失败：')
    for (const problem of problems) {
        console.error(`  ${problem}`)
    }
    process.exit(1)
}

console.log(
    `复用手检通过（${String(files.length)} 个源文件，含 ${String(vueScriptCount)} 个 Vue script 块）。`,
)
