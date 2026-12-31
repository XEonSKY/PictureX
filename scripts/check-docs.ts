import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, extname, join, resolve } from 'node:path'

const repoRoot = resolve(import.meta.dirname, '..')
const roots = [join(repoRoot, 'README.md'), join(repoRoot, 'docs')]
const ignoredDirs = new Set([
    'node_modules',
    'out',
    'dist',
    '.agents',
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
const docProblems: string[] = []

/** 用户文档禁止出现的实现细节、内部路径与决策类表述。 */
const userDocForbidden: readonly { readonly label: string; readonly needles: readonly string[] }[] =
    [
        {
            label: '内部路径或文件名',
            needles: [
                '.agents',
                '.dev/',
                'src/',
                'scripts/',
                'node_modules',
                'AGENTS.md',
                '.db',
                'config.json',
                'machine.json',
                'pixiv.json',
                'credentials.key',
                'package.json',
            ],
        },
        {
            label: '技术实现或内部决策术语',
            needles: [
                'Electron',
                'Vue',
                'SQLite',
                'IPC',
                'OAuth',
                'PKCE',
                'DPAPI',
                'keyring',
                'userData',
                'AppData',
                'SNI',
                'token',
                '数据库',
                '数据表',
                '架构',
                '决策',
                '实现方案',
                '门禁',
                '源码',
                '开发版',
                '资产',
            ],
        },
    ]

for (const file of files) {
    const text = readFileSync(file, 'utf8')
    const rel = file.slice(repoRoot.length + 1).replaceAll('\\', '/')
    for (const rule of userDocForbidden) {
        for (const needle of rule.needles) {
            if (text.toLowerCase().includes(needle.toLowerCase())) {
                docProblems.push(
                    `${rel}：用户文档面向普通个人用户，不得出现${rule.label}「${needle}」`,
                )
            }
        }
    }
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

if (docProblems.length > 0) {
    console.error('User docs check failed:')
    for (const item of docProblems) {
        console.error(`  ${item}`)
    }
    process.exit(1)
}

console.log(`Markdown link check passed (${files.length} files).`)
