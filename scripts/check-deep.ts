/**
 * 样式穿透审计：统计 .vue 里 :deep(...) 的用法并按归属分类。
 *
 * 规则：只有落到组件库内部类（.ant-*、.anticon*）的穿透算合规；自家类
 * （.px-* 与业务类）与元素/通配穿透都算违规。审计过的存量违规登记在
 * AUDITED_LEGACY 里，只允许减少，不允许新增。
 *
 * 用法：node scripts/check-deep.ts [--list]
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { extname, join, resolve } from 'node:path'

/** 仓库根目录。 */
const repoRoot = resolve(import.meta.dirname, '..')

/** 扫描范围：渲染层与共享组件库。 */
const scanRoots = [
    join(repoRoot, 'apps', 'web', 'src'),
    join(repoRoot, 'packages', 'renderer', 'src'),
    join(repoRoot, 'packages', 'ui', 'src'),
    join(repoRoot, 'packages', 'plugin-pixiv', 'src', 'renderer'),
    join(repoRoot, 'packages', 'plugin-viewer', 'src', 'renderer'),
]

/** :deep 记号。 */
const deepToken = ':deep('

/** 穿透归属。 */
type DeepKind = 'library' | 'own' | 'element'

/** 单处 :deep 记录。 */
interface DeepUsage {
    /** 仓库内相对路径（/ 分隔）。 */
    file: string
    /** 行号。 */
    line: number
    /** 规范化后的选择器。 */
    selector: string
    /** 归属分类。 */
    kind: DeepKind
}

/** 按文件汇总。 */
interface FileStat {
    file: string
    total: number
    library: number
    own: number
    element: number
}

/**
 * 审计登记的存量穿透：键为仓库内相对路径，值为已登记的 :deep 选择器。
 * 只允许减少；清理对应组件后用 --list 复核并删除登记项。
 */
const AUDITED_LEGACY: Record<string, readonly string[]> = {
    // 待办：相册页签需压过 PxTabs 默认间距，后续改为 PxTabs 变体属性。
    'packages/renderer/src/components/home/AlbumTabNav.vue': ['.px-tabs__item'],
    // 待办：全局相册页头需要在父级收紧间距，后续改为 PxPageHeader 的紧凑变体。
    'packages/renderer/src/components/home/GlobalAlbumPanel.vue': [
        '.px-page-header',
        '.px-page-header .px-page-titles',
        '.px-page-header .px-page-title',
        '.px-page-header .px-page-subtitle',
        '.px-page-header .px-page-actions',
        '.px-tabs__item',
    ],
}

/**
 * 递归收集 .vue 文件。
 *
 * @param directory 起始目录
 * @param files 结果数组
 * @returns .vue 绝对路径列表
 */
function collectVueFiles(directory: string, files: string[] = []): string[] {
    if (!existsSync(directory)) {
        return files
    }
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const fullPath = join(directory, entry.name)
        if (entry.isDirectory()) {
            collectVueFiles(fullPath, files)
            continue
        }
        if (entry.isFile() && extname(entry.name) === '.vue') {
            files.push(fullPath)
        }
    }
    return files
}

/**
 * 提取源码里所有 :deep(...) 的选择器与行号。
 *
 * @param source 文件内容
 * @returns 选择器与行号列表
 */
function extractDeepUsages(source: string): { selector: string; line: number }[] {
    const usages: { selector: string; line: number }[] = []
    let cursor = source.indexOf(deepToken)
    while (cursor !== -1) {
        const start = cursor + deepToken.length
        let depth = 1
        let index = start
        while (index < source.length && depth > 0) {
            const char = source[index]
            if (char === '(') {
                depth += 1
            } else if (char === ')') {
                depth -= 1
            }
            index += 1
        }
        usages.push({
            selector: source
                .slice(start, index - 1)
                .replace(/\s+/g, ' ')
                .trim(),
            line: source.slice(0, cursor).split('\n').length,
        })
        cursor = source.indexOf(deepToken, index)
    }
    return usages
}

/**
 * 取选择器的最后一节复合选择器，并剥掉伪类与伪元素。
 *
 * @param selector :deep() 内的选择器
 * @returns 判定归属用的主体选择器
 */
function subjectOf(selector: string): string {
    const withoutPseudo = selector.split('::')[0]?.replace(/:{1,2}[a-zA-Z-]+(?:\([^)]*\))?/g, '')
    const parts = (withoutPseudo ?? '').split(/[\s>+~]+/).filter(Boolean)
    return parts[parts.length - 1] ?? ''
}

/**
 * 按主体选择器的类名判断归属。
 *
 * @param selector :deep() 内的选择器
 * @returns 组件库内部类、自家类或元素/通配
 */
function classifyDeep(selector: string): DeepKind {
    const classes = [...subjectOf(selector).matchAll(/\.([A-Za-z0-9_-]+)/g)].map(
        (match) => match[1] ?? '',
    )
    const isLibrary = classes.some(
        (name) => name.startsWith('ant-') || name === 'anticon' || name.startsWith('anticon-'),
    )
    if (isLibrary) {
        return 'library'
    }
    return classes.length > 0 ? 'own' : 'element'
}

/**
 * 判断一处穿透是否已在审计登记表里。
 *
 * @param usage 穿透记录
 * @returns 是否已登记
 */
function isAudited(usage: DeepUsage): boolean {
    return AUDITED_LEGACY[usage.file]?.includes(usage.selector) ?? false
}

/** 仅打印明细模式。 */
const listMode = process.argv.includes('--list')

const usages: DeepUsage[] = []
for (const root of scanRoots) {
    for (const file of collectVueFiles(root)) {
        const relativePath = file.slice(repoRoot.length + 1).replaceAll('\\', '/')
        const source = readFileSync(file, 'utf8')
        for (const { selector, line } of extractDeepUsages(source)) {
            usages.push({ file: relativePath, line, selector, kind: classifyDeep(selector) })
        }
    }
}

const stats = new Map<string, FileStat>()
for (const usage of usages) {
    const stat = stats.get(usage.file) ?? {
        file: usage.file,
        total: 0,
        library: 0,
        own: 0,
        element: 0,
    }
    stat.total += 1
    stat[usage.kind] += 1
    stats.set(usage.file, stat)
}

const violations = usages.filter((usage) => usage.kind !== 'library')
const audited = violations.filter(isAudited)
const fresh = violations.filter((usage) => !isAudited(usage))
const seen = new Set(usages.map((usage) => `${usage.file}::${usage.selector}`))
const stale = Object.entries(AUDITED_LEGACY).flatMap(([file, selectors]) =>
    selectors.filter((selector) => !seen.has(`${file}::${selector}`)),
)

const libraryCount = usages.length - violations.length
const ownCount = usages.filter((usage) => usage.kind === 'own').length
const elementCount = usages.filter((usage) => usage.kind === 'element').length

console.log(
    `样式穿透审计：${String(usages.length)} 处 / ${String(stats.size)} 个文件（:deep 用法）`,
)
console.log(`  组件库内部类（允许）  ${String(libraryCount).padStart(4)} 处`)
console.log(`  自家类（违规）        ${String(ownCount).padStart(4)} 处`)
console.log(`  元素/通配（违规）     ${String(elementCount).padStart(4)} 处`)

const topFiles = [...stats.values()]
    .sort((left, right) => right.total - left.total || left.file.localeCompare(right.file))
    .slice(0, 8)
console.log('Top 文件（总 / 库 / 违规）：')
for (const stat of topFiles) {
    const bad = stat.own + stat.element
    console.log(
        `  ${String(stat.total).padStart(3)} / ${String(stat.library).padStart(3)} / ${String(bad).padStart(3)}  ${stat.file}`,
    )
}

console.log(
    `已登记存量：${String(audited.length)} 处（可清理登记 ${String(stale.length)} 条），清单见本脚本的 AUDITED_LEGACY。`,
)

if (listMode) {
    console.log('违规明细：')
    for (const usage of violations) {
        const mark = isAudited(usage) ? '待办' : '新增'
        console.log(`  [${mark}] ${usage.file}:${String(usage.line)}  :deep(${usage.selector})`)
    }
}

if (fresh.length > 0) {
    console.error(`样式穿透门禁失败：新增 ${String(fresh.length)} 处自定义类/元素穿透。`)
    for (const usage of fresh) {
        console.error(
            `  ${usage.file}:${String(usage.line)}  :deep(${usage.selector})（${usage.kind === 'own' ? '自家类' : '元素/通配'}）`,
        )
    }
    console.error('只允许穿透组件库内部类（.ant-*）；自家组件改用 props、变体或插槽。')
    process.exit(1)
}

console.log('样式穿透门禁通过：没有新增自定义类/元素穿透。')
