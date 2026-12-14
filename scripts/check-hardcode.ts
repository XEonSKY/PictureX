import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { extname, join, resolve } from 'node:path'

const repoRoot = resolve(import.meta.dirname, '..')
// 插件渲染层与宿主共用同一套视觉契约，一并纳入扫描。
const targets = [
    join(repoRoot, 'apps', 'web', 'src'),
    join(repoRoot, 'packages', 'renderer', 'src'),
    join(repoRoot, 'packages', 'app-ui', 'src'),
    join(repoRoot, 'packages', 'app-shell', 'src'),
    join(repoRoot, 'packages', 'plugin-pixiv', 'src', 'renderer'),
    join(repoRoot, 'packages', 'plugin-viewer', 'src', 'renderer'),
]
const hexColor = /#[0-9a-f]{3,8}\b/i
const functionalColor = /\brgba?\(/i
const cjk = /[\u4e00-\u9fff]/

/**
 * 递归收集 Vue 文件。
 * @param target 目录
 * @param files 结果数组
 * @returns Vue 文件列表
 */
function collectVue(target: string, files: string[] = []): string[] {
    if (!existsSync(target)) {
        return files
    }
    for (const entry of readdirSync(target, { withFileTypes: true })) {
        const fullPath = join(target, entry.name)
        if (entry.isDirectory()) {
            collectVue(fullPath, files)
            continue
        }
        if (statSync(fullPath).isFile() && extname(fullPath).toLowerCase() === '.vue') {
            files.push(fullPath)
        }
    }
    return files
}

/**
 * 递归收集 CSS 文件。
 * @param target 目录
 * @param files 结果数组
 * @returns CSS 文件列表
 */
function collectStyles(target: string, files: string[] = []): string[] {
    if (!existsSync(target)) {
        return files
    }
    for (const entry of readdirSync(target, { withFileTypes: true })) {
        const fullPath = join(target, entry.name)
        if (entry.isDirectory()) {
            collectStyles(fullPath, files)
            continue
        }
        if (statSync(fullPath).isFile() && extname(fullPath).toLowerCase() === '.css') {
            files.push(fullPath)
        }
    }
    return files
}

/**
 * 去掉注释，只保留会进入构建产物的代码与模板文本。
 *
 * 注释允许使用中文，因此必须先剥离注释再判断，否则两条规范会互相打架。
 *
 * @param source 文件内容
 * @returns 每行剥离注释后的文本
 */
function stripComments(source: string): string[] {
    const lines: string[] = []
    let inBlockComment = false
    for (const raw of source.split(/\r?\n/)) {
        let line = raw
        if (inBlockComment) {
            const end = line.indexOf('*/')
            if (end < 0) {
                lines.push('')
                continue
            }
            line = line.slice(end + 2)
            inBlockComment = false
        }
        let output = ''
        let index = 0
        while (index < line.length) {
            const rest = line.slice(index)
            if (rest.startsWith('<!--')) {
                const end = line.indexOf('-->', index)
                if (end < 0) {
                    break
                }
                index = end + 3
                continue
            }
            if (rest.startsWith('/*')) {
                const end = line.indexOf('*/', index + 2)
                if (end < 0) {
                    inBlockComment = true
                    break
                }
                index = end + 2
                continue
            }
            if (rest.startsWith('//') && line[index - 1] !== ':') {
                break
            }
            output += line[index]
            index += 1
        }
        lines.push(output)
    }
    return lines
}

const problems: string[] = []

for (const file of targets.flatMap((target) => collectVue(target))) {
    const code = stripComments(readFileSync(file, 'utf8'))
    code.forEach((line, index) => {
        if (hexColor.test(line)) {
            problems.push(`${file}:${index + 1} 出现裸十六进制色值`)
        }
        if (functionalColor.test(line)) {
            problems.push(`${file}:${index + 1} 出现裸 rgb/rgba 色值`)
        }
        if (cjk.test(line)) {
            problems.push(`${file}:${index + 1} 出现未国际化中文文案`)
        }
    })
}

// 全局样式同样不允许裸色值：颜色只能来自 Token 源。
for (const file of collectStyles(join(repoRoot, 'apps', 'web', 'src'))) {
    const code = stripComments(readFileSync(file, 'utf8'))
    code.forEach((line, index) => {
        if (functionalColor.test(line)) {
            problems.push(`${file}:${index + 1} 出现裸 rgb/rgba 色值`)
        }
    })
}

if (problems.length > 0) {
    console.error('硬编码检查失败：')
    for (const problem of problems) {
        console.error(`  ${problem}`)
    }
    process.exit(1)
}

console.log('硬编码检查通过。')
