/**
 * 生产依赖版本合规断言（5-21）。
 *
 * 断言两件事：
 * 1. 直接生产依赖不使用 RC / dev / beta / alpha / next 预发布版本；
 * 2. 锁定文件（package-lock）里实际安装的生产依赖（dependencies 树）没有预发布版本。
 *
 * 预发布版本随时可能被上游覆盖或撤回，发布产物里出现会破坏可复现构建。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const repoRoot = resolve(import.meta.dirname, '..')
const manifest = JSON.parse(readFileSync(resolve(repoRoot, 'package.json'), 'utf8')) as {
    dependencies?: Record<string, string>
    devDependencies?: Record<string, string>
}
const lock = JSON.parse(readFileSync(resolve(repoRoot, 'package-lock.json'), 'utf8')) as {
    packages?: Record<string, { version?: unknown; dev?: unknown }>
}

/** 已知且被容忍的预发布版本；当前没有。 */
const toleratedPrereleases = new Set<string>()

/**
 * 开发依赖允许预发布的显式名单（BLD-14）：
 * - vitepress：最新稳定版尚未发布 alpha 版对应的文档特性，仅文档构建使用。
 */
const toleratedDevPrereleases = new Map<string, string>([['vitepress', '文档站仅 dev 使用 alpha']])

/** 是否为预发布版本号（RC/dev/beta/alpha/next/canary/insider）。 */
function isPrerelease(version: string): boolean {
    return /[-.](rc|dev|beta|alpha|next|canary|insider)/i.test(version)
}

const problems: string[] = []

// 1. 直接生产依赖的版本约束。
for (const [name, range] of Object.entries(manifest.dependencies ?? {})) {
    if (isPrerelease(range)) {
        problems.push(`package.json dependencies：${name}@${range} 是预发布版本`)
    }
}

// 1b. 开发依赖的版本约束：仅允许显式登记在案的 pre-release 工具链（BLD-14）。
for (const [name, range] of Object.entries(manifest.devDependencies ?? {})) {
    if (isPrerelease(range) && !toleratedDevPrereleases.has(name)) {
        problems.push(`package.json devDependencies：${name}@${range} 未经允许使用预发布版本`)
    }
}

// 2. 锁定文件中生产依赖树的实际版本。
for (const [location, entry] of Object.entries(lock.packages ?? {})) {
    if (location === '') {
        continue
    }
    // dev 标记的包在依赖图里只被开发链路引用，不算生产依赖。
    if (entry.dev === true) {
        continue
    }
    const version = typeof entry.version === 'string' ? entry.version : null
    if (version === null) {
        continue
    }
    if (isPrerelease(version) && !toleratedPrereleases.has(location)) {
        problems.push(`package-lock：${location}@${version} 是预发布版本（生产依赖图）`)
    }
}

if (problems.length > 0) {
    console.error('Runtime dependency check failed:')
    for (const problem of problems) {
        console.error(`  ${problem}`)
    }
    process.exit(1)
}

console.log('Runtime dependency check passed: no RC/dev prerelease versions.')
