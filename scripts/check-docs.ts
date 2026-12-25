import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, extname, join, resolve } from 'node:path'

const repoRoot = resolve(import.meta.dirname, '..')
const roots = [join(repoRoot, 'README.md'), join(repoRoot, 'docs')]
const ignoredDirs = new Set([
    'node_modules',
    'out',
    'dist',
    '.dev',
    '.git',
    'antdv-next',
    '.vitepress',
])

/**
 * 递归收集 Markdown 文件。
 * @param target 文件或目录
 * @param files 结果数组
 * @returns Markdown 文件列表
 */
function collectMarkdown(target: string, files: string[] = []): string[] {
    if (!existsSync(target)) {
        return files
    }
    const stat = statSync(target)
    if (stat.isFile()) {
        if (extname(target).toLowerCase() === '.md') {
            files.push(target)
        }
        return files
    }
    for (const entry of readdirSync(target, { withFileTypes: true })) {
        if (ignoredDirs.has(entry.name)) {
            continue
        }
        collectMarkdown(join(target, entry.name), files)
    }
    return files
}

const files = roots.flatMap((root) => collectMarkdown(root))
const missing: string[] = []

for (const file of files) {
    const text = readFileSync(file, 'utf8')
    for (const match of text.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
        const raw = match[1]?.trim()
        if (!raw || /^(https?:|mailto:|#)/.test(raw)) {
            continue
        }
        const target = raw.split('#')[0]
        if (!target) {
            continue
        }
        // VitePress 站内链接以 / 开头，按文档根目录解析。
        const resolved = target.startsWith('/')
            ? resolve(repoRoot, 'docs', target.slice(1))
            : resolve(dirname(file), target)
        if (!existsSync(resolved)) {
            missing.push(`${file} -> ${target}`)
        }
    }
}

if (missing.length > 0) {
    console.error('Markdown link check failed:')
    for (const item of missing) {
        console.error(`  ${item}`)
    }
    process.exit(1)
}

console.log(`Markdown link check passed (${files.length} files).`)
