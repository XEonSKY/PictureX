import { existsSync, readdirSync, statSync } from 'node:fs'
import { extname, join, relative, resolve } from 'node:path'

const repoRoot = resolve(import.meta.dirname, '..')
const allowedTopLevelDirs = new Set([
    '.agents',
    '.dev',
    // 本地工具目录，已在 .gitignore 中忽略。
    '.workbuddy',
    '.screenshots',
    '.trae',
    '.qoder-input-images',
    '.git',
    '.github',
    '.vitepress',
    'apps',
    'dist',
    'docs',
    'examples',
    'node_modules',
    'packages',
    'scripts',
])
const allowedTopLevelFiles = new Set([
    // git worktree 的 .git 是指向主仓库的文本文件，克隆里则是目录。
    '.git',
    '.editorconfig',
    '.gitattributes',
    '.gitignore',
    '.npmrc',
    '.nvmrc',
    '.oxlintrc.json',
    '.oxlintrc.types.json',
    '.prettierignore',
    '.prettierrc.json',
    '.syncpackrc.json',
    'AGENTS.md',
    'LICENSE',
    'LICENSE.md',
    'README.md',
    'bun.lock',
    'bun.lockb',
    'package-lock.json',
    'package.json',
    'tsconfig.base.json',
    'tsconfig.json',
    'tsconfig.scripts.json',
    'vitest.config.ts',
])
const ignoredDirs = new Set([
    '.agents',
    '.dev',
    '.git',
    '.vitepress',
    '.workbuddy',
    '.screenshots',
    '.qoder-input-images',
    'dist',
    'node_modules',
])
const tempExtensions = new Set(['.log', '.tmp', '.bak', '.orig', '.rej', '.tsbuildinfo'])

const problems: string[] = []

for (const entry of readdirSync(repoRoot, { withFileTypes: true })) {
    if (entry.isDirectory()) {
        if (!allowedTopLevelDirs.has(entry.name)) {
            problems.push(`根目录存在未登记的目录：${entry.name}`)
        }
        continue
    }
    if (!allowedTopLevelFiles.has(entry.name)) {
        problems.push(`根目录存在未登记的文件：${entry.name}`)
    }
}

/**
 * 递归扫描临时文件后缀。
 * @param directory 目录
 * @returns 无
 */
function scanTempFiles(directory: string): void {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const fullPath = join(directory, entry.name)
        if (entry.isDirectory()) {
            if (!ignoredDirs.has(entry.name)) {
                scanTempFiles(fullPath)
            }
            continue
        }
        if (statSync(fullPath).isFile() && tempExtensions.has(extname(fullPath).toLowerCase())) {
            problems.push(`发现未清理的临时文件：${relative(repoRoot, fullPath)}`)
        }
    }
}

scanTempFiles(repoRoot)

/** 只允许存放静态源码的目录。 */
const sourceRoots = ['apps', 'packages', 'docs', 'scripts', '.vitepress']

/** 源码目录内允许存在的生成物目录。 */
const generatedDirs = new Set(['node_modules', 'dist', '.vite', '.vite-temp', '.vitest-cache'])

/**
 * 检查源码目录内是否出现运行时写入。
 *
 * @param directory 目录
 * @returns 无
 */
function scanRuntimeArtifacts(directory: string): void {
    try {
        for (const entry of readdirSync(directory, { withFileTypes: true })) {
            if (!entry.isDirectory()) {
                continue
            }
            const fullPath = join(directory, entry.name)
            if (entry.name === '.dev') {
                problems.push(`源码目录内出现运行时数据目录：${relative(repoRoot, fullPath)}`)
                continue
            }
            if (!generatedDirs.has(entry.name)) {
                scanRuntimeArtifacts(fullPath)
            }
        }
    } catch {
        return
    }
}

for (const root of sourceRoots) {
    const directory = join(repoRoot, root)
    if (existsSync(directory)) {
        scanRuntimeArtifacts(directory)
    }
}

/**
 * 计算目录内文件的路径与大小指纹。
 * @param directory 目录
 * @param output 结果数组
 * @returns 指纹数组
 */
function treeSignature(directory: string, output: string[] = []): string[] {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const fullPath = join(directory, entry.name)
        if (entry.isDirectory()) {
            treeSignature(fullPath, output)
            continue
        }
        output.push(`${fullPath.slice(directory.length)}:${String(statSync(fullPath).size)}`)
    }
    return output.sort()
}

/**
 * 检查 node_modules 中的工作区包是否为源码链接。
 *
 * 非符号链接即为安装异常留下的副本，会与源码漂移，
 * 让不经过 vite 别名的工具读到旧代码。
 *
 * @returns 无
 */
function checkWorkspaceLinks(): void {
    const packagesDir = join(repoRoot, 'packages')
    if (!existsSync(packagesDir)) {
        return
    }
    const warnings: string[] = []
    const roots = [
        join(repoRoot, 'node_modules'),
        ...readdirSync(join(repoRoot, 'apps'), { withFileTypes: true })
            .filter((entry) => entry.isDirectory())
            .map((entry) => join(repoRoot, 'apps', entry.name, 'node_modules')),
    ]
    for (const root of roots) {
        for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
            if (!entry.isDirectory()) {
                continue
            }
            const linked = join(root, '@picturex', entry.name)
            if (!existsSync(linked) || statSync(linked).isSymbolicLink()) {
                continue
            }
            const source = join(packagesDir, entry.name, 'src')
            const copy = join(linked, 'src')
            if (!existsSync(source) || !existsSync(copy)) {
                continue
            }
            const left = treeSignature(source).join('|')
            const right = treeSignature(copy).join('|')
            if (left !== right) {
                warnings.push(
                    `${relative(repoRoot, linked)} 是副本且已与 packages/${entry.name}/src 漂移`,
                )
            }
        }
    }
    if (warnings.length > 0) {
        console.warn('依赖副本告警（不阻断，执行 bun install 可恢复符号链接）：')
        for (const warning of warnings) {
            console.warn(`  ${warning}`)
        }
    }
}

checkWorkspaceLinks()

if (problems.length > 0) {
    console.error('工作区洁净检查失败：')
    for (const problem of problems) {
        console.error(`  ${problem}`)
    }
    process.exit(1)
}

console.log('工作区洁净检查通过。')
