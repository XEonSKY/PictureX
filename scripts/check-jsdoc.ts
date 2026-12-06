import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { extname, join, resolve } from 'node:path'

const repoRoot = resolve(import.meta.dirname, '..')
const targets = [
    join(repoRoot, 'packages'),
    join(repoRoot, 'apps', 'desktop', 'src'),
    join(repoRoot, 'apps', 'web', 'src'),
    join(repoRoot, 'apps', 'web', 'server.ts'),
]
const exportPattern =
    /export\s+(?:declare\s+)?(?:async\s+)?(?:function|class|interface|type|const|enum)\s+(\w+)/g

/**
 * 递归收集 TypeScript 源文件。
 * @param target 目录
 * @param files 结果数组
 * @returns 源文件列表
 */
function collectTypeScript(target: string, files: string[] = []): string[] {
    if (!existsSync(target)) {
        return files
    }
    const targetStat = statSync(target)
    if (targetStat.isFile()) {
        if (
            extname(target) === '.ts' &&
            !target.endsWith('.test.ts') &&
            !target.endsWith('.d.ts')
        ) {
            files.push(target)
        }
        return files
    }
    for (const entry of readdirSync(target, { withFileTypes: true })) {
        const fullPath = join(target, entry.name)
        if (entry.isDirectory()) {
            if (entry.name === 'node_modules' || entry.name === 'dist') {
                continue
            }
            collectTypeScript(fullPath, files)
            continue
        }
        if (!statSync(fullPath).isFile() || extname(fullPath) !== '.ts') {
            continue
        }
        if (entry.name.endsWith('.test.ts') || entry.name.endsWith('.d.ts')) {
            continue
        }
        files.push(fullPath)
    }
    return files
}

const problems: string[] = []

for (const file of targets.flatMap((target) => collectTypeScript(target))) {
    const lines = readFileSync(file, 'utf8').split(/\r?\n/)
    lines.forEach((line, index) => {
        for (const match of line.matchAll(exportPattern)) {
            const name = match[1]
            // 正常导出的 JSDoc 常带多段说明，窗口过窄会把合规注释误判为缺失。
            const context = lines.slice(Math.max(0, index - 24), index).join('\n')
            if (!context.includes('/**')) {
                problems.push(`${file}:${index + 1} 导出 ${name} 缺少中文 JSDoc`)
            }
        }
    })
}

if (problems.length > 0) {
    console.error('JSDoc 检查失败：')
    for (const problem of problems) {
        console.error(`  ${problem}`)
    }
    process.exit(1)
}

console.log('JSDoc 检查通过。')
