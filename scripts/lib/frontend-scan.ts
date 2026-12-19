/**
 * 门禁共享前端扫描库（5-7 门禁 AST 化）。
 *
 * 统一「收集文件 → 拆 SFC 块 → 解析 AST」的入口：
 * - `.vue` 用 @vue/compiler-sfc 拆 script/template/style 块（模板还有现成 AST）；
 * - `.ts` / script 块用 oxc-parser 解析，注释与节点都带精确偏移，
 *   取代过去「整行正则 + 手写注释剥离」的脆弱口径。
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { extname, join, resolve } from 'node:path'
import { parseSync, type Comment } from 'oxc-parser'
import { parse as parseSfc } from '@vue/compiler-sfc'

/** 仓库根目录（本库位于 scripts/lib，向上两级）。 */
export const repoRoot = resolve(import.meta.dirname, '..', '..')

/** 递归收集文件。 */
export function collectFiles(root: string, extensions: readonly string[]): string[] {
    if (!existsSync(root)) {
        return []
    }
    const exts = new Set(extensions)
    const files: string[] = []
    const walk = (dir: string): void => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
            if (entry.name === 'node_modules' || entry.name === 'dist') {
                continue
            }
            const fullPath = join(dir, entry.name)
            if (entry.isDirectory()) {
                walk(fullPath)
                continue
            }
            if (statSync(fullPath).isFile() && exts.has(extname(fullPath).toLowerCase())) {
                files.push(fullPath)
            }
        }
    }
    walk(root)
    return files
}

/** 拆出的单个源码块。 */
export interface SourceBlock {
    /** 块内容 */
    readonly content: string
    /** 内容在源文件中的起始偏移，行号换算用 */
    readonly startOffset: number
    /** 块在源文件中的起始行（1 起） */
    readonly startLine: number
}

/** 拆出的 SFC。 */
export interface VueFile {
    /** 文件绝对路径 */
    readonly file: string
    /** script 块（可能没有） */
    readonly script: SourceBlock | null
    /** template 块（可能没有） */
    readonly template: SourceBlock | null
    /** style 块列表 */
    readonly styles: readonly SourceBlock[]
    /** 整个源文件内容 */
    readonly source: string
}

/**
 * 读取并拆分一个 SFC；解析失败时抛错。
 *
 * @param file .vue 文件路径
 * @returns 拆分结果
 */
export function parseVueFile(file: string): VueFile {
    const source = readFileSync(file, 'utf8')
    const { descriptor } = parseSfc(source, { filename: file })
    const toBlock = (
        block: { content: string; loc: { start: { offset: number; line: number } } } | null,
    ): SourceBlock | null =>
        block === null
            ? null
            : {
                  content: block.content,
                  startOffset: block.loc.start.offset,
                  startLine: block.loc.start.line,
              }
    return {
        file,
        source,
        script: toBlock(descriptor.script ?? descriptor.scriptSetup),
        template: toBlock(descriptor.template),
        styles: descriptor.styles.map((style) => ({
            content: style.content,
            startOffset: style.loc.start.offset,
            startLine: style.loc.start.line,
        })),
    }
}

/** oxc 程序节点的最小形状（本库只用到 start/end/body/comments）。 */
export interface Program {
    readonly body: readonly Node[]
    readonly start?: number
    readonly end?: number
}

/** AST 节点最小形状。 */
export interface Node {
    readonly type: string
    readonly start?: number
    readonly end?: number
    readonly [key: string]: unknown
}

/** 解析结果。 */
export interface ParsedModule {
    /** AST 程序体 */
    readonly program: Program
    /** 注释列表（含 JSDoc 块） */
    readonly comments: readonly Comment[]
}

/**
 * 解析一段 TS/JS 源码。
 *
 * @param content 源码
 * @param virtualName 虚拟文件名（报错定位用）
 * @returns AST 与注释
 * @throws {Error} 解析失败时抛出（携带前 3 条错误）
 */
export function parseModule(content: string, virtualName = 'gate.ts'): ParsedModule {
    const result = parseSync(virtualName, content)
    if (result.errors.length > 0) {
        const messages = result.errors
            .slice(0, 3)
            .map(
                (error) =>
                    `${error.message} (line ${String((error as unknown as { lineno?: number }).lineno ?? '?')})`,
            )
        throw new Error(`语法解析失败：${messages.join('；')}`)
    }
    return {
        program: result.program as unknown as Program,
        comments: result.comments ?? [],
    }
}

/**
 * 把 AST 偏移换算成行号。
 *
 * @param content 源码
 * @param offset 偏移
 * @returns 行号（1 起）
 */
export function lineOf(content: string, offset: number): number {
    let line = 1
    for (let index = 0; index < offset && index < content.length; index += 1) {
        if (content[index] === '\n') {
            line += 1
        }
    }
    return line
}

/**
 * 深度遍历 AST 节点。
 *
 * @param node 起始节点
 * @param visit 访问回调；返回 false 停止下钻
 * @returns 无
 */
export function walkNodes(node: unknown, visit: (node: Node) => void): void {
    if (node === null || typeof node !== 'object') {
        return
    }
    if (Array.isArray(node)) {
        for (const item of node) {
            walkNodes(item, visit)
        }
        return
    }
    const candidate = node as Node
    if (typeof candidate.type !== 'string') {
        return
    }
    visit(candidate)
    for (const value of Object.values(candidate)) {
        walkNodes(value, visit)
    }
}

/** 带位置的字符串字面量。 */
export interface LiteralHit {
    /** 字符串值 */
    readonly value: string
    /** 起始偏移 */
    readonly start: number
}

/**
 * 收集模块里的字符串字面量（含模板字符串的静态部分忽略，只取整模板）。
 *
 * @param parsed 解析结果
 * @param content 源码（用于从模板字符串提取静态内容）
 * @returns 字面量列表
 */
export function stringLiterals(parsed: ParsedModule): LiteralHit[] {
    const hits: LiteralHit[] = []
    walkNodes(parsed.program, (node) => {
        if (node.type === 'Literal' && typeof node['raw'] === 'string') {
            const raw = node['raw'] as string
            if ((raw.startsWith("'") || raw.startsWith('"')) && typeof node['value'] === 'string') {
                hits.push({ value: node['value'] as string, start: node.start ?? 0 })
            }
        }
        if (node.type === 'TemplateLiteral') {
            const quasis = node['quasis'] as { raw?: unknown }[] | undefined
            const expressions = node['expressions'] as unknown[] | undefined
            // 只把没有插值的模板字符串当字面量；带插值的动态串不算。
            const first = quasis?.[0]?.['raw']
            if (expressions?.length === 0 && typeof first === 'string') {
                hits.push({ value: first, start: node.start ?? 0 })
            }
        }
    })
    return hits
}

/** 顶层导出声明。 */
export interface ExportedSymbol {
    /** 符号名；匿名导出（如 export default）为 null */
    readonly name: string | null
    /** 声明起始偏移 */
    readonly start: number
}

/**
 * 收集模块的顶层具名导出。
 *
 * @param parsed 解析结果
 * @returns 导出符号列表
 */
export function topLevelExports(parsed: ParsedModule): ExportedSymbol[] {
    const symbols: ExportedSymbol[] = []
    for (const statement of parsed.program.body) {
        if (statement.type === 'ExportNamedDeclaration') {
            // 纯转发（export { … } from './x'）与裸列表不承载声明本身，跳过；
            // 与旧口径一致——旧正则只匹配 export function/class/... 声明。
            const hasSource =
                typeof statement['source'] === 'object' && statement['source'] !== null
            const declaration = statement['declaration'] as Node | null | undefined
            if (hasSource || !declaration) {
                continue
            }
            // 紧邻判定要从 `export` 关键字开始：声明节点的 start 不含 export 前缀。
            const keywordStart = statement.start ?? 0
            if (declaration) {
                const id = declaration['id'] as { name?: unknown } | undefined
                if (id && typeof id.name === 'string') {
                    symbols.push({ name: id.name, start: keywordStart })
                    continue
                }
                // export const a = 1, b = 2 等多声明
                const declarations = declaration['declarations'] as
                    { id?: { name?: unknown } }[] | undefined
                if (Array.isArray(declarations)) {
                    for (const item of declarations) {
                        const name = item.id?.name
                        if (typeof name === 'string') {
                            symbols.push({ name, start: keywordStart })
                        }
                    }
                }
                continue
            }
            const specifiers = statement['specifiers'] as
                { local?: { name?: unknown } }[] | undefined
            for (const specifier of specifiers ?? []) {
                const name = specifier.local?.name
                if (typeof name === 'string') {
                    symbols.push({ name, start: keywordStart })
                }
            }
        }
    }
    return symbols
}

/**
 * 找出紧邻某个偏移之前的块注释（中间只允许空白）。
 *
 * @param comments 注释列表
 * @param offset 目标偏移
 * @returns 紧邻的块注释；没有则返回 null
 */
export function adjacentBlockComment(comments: readonly Comment[], offset: number): Comment | null {
    let adjacent: Comment | null = null
    for (const comment of comments) {
        if (comment.end <= offset && comment.type === 'Block') {
            if (adjacent === null || comment.end > adjacent.end) {
                adjacent = comment
            }
        }
    }
    if (adjacent === null) {
        return null
    }
    return adjacent
}

/**
 * 判断两个偏移之间是否只有空白（含换行）。
 *
 * @param content 源码
 * @param start 起始偏移
 * @param end 结束偏移
 * @returns 只含空白时为 true
 */
export function onlyWhitespaceBetween(content: string, start: number, end: number): boolean {
    for (let index = start; index < end && index < content.length; index += 1) {
        if (!/\s/.test(content[index] ?? '')) {
            return false
        }
    }
    return true
}

/** 是否包含中文。 */
export const containsCjk = (text: string): boolean => /[\u4e00-\u9fff]/.test(text)
