/**
 * node_modules 重复模块检测（5-5「vendor 重复模块」检测）。
 *
 * antdv-next 等上游会把共享库锁定到旧版本；npm `overrides` 只能收敛白名单
 * 内的包，新增重复没人发现。这里只检查**生产依赖**（运行时同一进程会真正
 * 加载的包）：任一直接生产依赖在依赖树里出现多个版本即失败。
 * 开发期工具链（electron-builder、vitepress 各带各的 vite/semver）不算，
 * 它们不进运行时。
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

/** 仓库根目录。 */
const root = resolve(import.meta.dirname, '..')
/** node_modules 目录。 */
const modulesRoot = join(root, 'node_modules')

/** 生产依赖清单，来自根 package.json。 */
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
    dependencies?: Record<string, string>
}
/** 关注的包名：全部直接生产依赖。 */
const watched = new Set(Object.keys(manifest.dependencies ?? {}))

/** 包名 → 版本 → 全部副本（路径 + 直属宿主包；宿主为 null 表示顶层安装）。 */
const versions = new Map<string, Map<string, Array<{ path: string; owner: string | null }>>>()
/** 扫描到的包总数。 */
let packageCount = 0

/**
 * 递归收集 package.json。
 *
 * @param dir 当前目录
 * @param depth 当前相对 node_modules 的层级
 * @returns 无
 */
function collect(dir: string, depth: number): void {
    let entries
    try {
        entries = readdirSync(dir, { withFileTypes: true })
    } catch {
        return
    }
    for (const entry of entries) {
        const path = join(dir, entry.name)
        if (!entry.isDirectory()) {
            continue
        }
        if (entry.name.startsWith('.') || entry.name === 'test' || entry.name === 'dist') {
            // 跳过隐藏目录；test/dist 内的样例 package.json 不算重复安装。
            continue
        }
        if (entry.name.startsWith('@')) {
            collect(path, depth)
            continue
        }
        const manifest = join(path, 'package.json')
        if (
            readdirSync(path, { withFileTypes: true }).some((item) => item.name === 'package.json')
        ) {
            try {
                const parsed = JSON.parse(readFileSync(manifest, 'utf8')) as {
                    name?: unknown
                    version?: unknown
                }
                const name = typeof parsed.name === 'string' ? parsed.name : null
                const version = typeof parsed.version === 'string' ? parsed.version : null
                if (name && version) {
                    packageCount += 1
                    const bucket =
                        versions.get(name) ??
                        new Map<string, Array<{ path: string; owner: string | null }>>()
                    // 记录该副本的「直属宿主包」：嵌套副本在谁的 node_modules 下。
                    const relativePath = relative(modulesRoot, path)
                    const segments = relativePath.split(/[\\/]/)
                    const owner = segments.includes('node_modules')
                        ? (segments[segments.lastIndexOf('node_modules') - 1] ?? null)
                        : null
                    const copies = bucket.get(version) ?? []
                    copies.push({ path: relative(root, path), owner })
                    bucket.set(version, copies)
                    versions.set(name, bucket)
                }
            } catch {
                // 清单损坏：跳过（npm 会保证主包可解析）。
            }
        }
        collect(path, depth + 1)
    }
}

collect(modulesRoot, 0)

const duplicates = [...versions.entries()]
    .filter(([name]) => watched.has(name))
    .map(([name, bucket]) => {
        // 每个版本只保留运行时副本：顶层安装（owner=null）或宿主是直接生产依赖。
        const runtime = [...bucket.entries()]
            .map(([version, copies]) => ({
                version,
                copies: copies.filter((copy) => copy.owner === null || watched.has(copy.owner)),
            }))
            .filter((entry) => entry.copies.length > 0)
        return { name, runtime }
    })
    .filter((item) => {
        // 多版本，或同一版本存在多份运行时副本（原先只按版本去重，漏报同版本多副本，BLD-13）。
        if (item.runtime.length > 1) {
            return true
        }
        return item.runtime.some((entry) => entry.copies.length > 1)
    })
    .sort((left, right) => left.name.localeCompare(right.name))

console.log(
    `[check:dup-deps] 扫描 ${String(packageCount)} 个包，生产依赖中 ${String(duplicates.length)} 个运行时重复`,
)

if (duplicates.length > 0) {
    for (const item of duplicates) {
        const detail = item.runtime
            .map(
                (entry) =>
                    `${entry.version}×${String(entry.copies.length)}（${entry.copies
                        .map((copy) => copy.path)
                        .join('；')}）`,
            )
            .join(', ')
        console.error(`  ${item.name}: ${detail}`)
    }
    console.error(
        `[check:dup-deps] failed:同进程存在多版本或多副本包。请用 npm overrides 统一，或排查上游锁定的旧版本。`,
    )
    process.exit(1)
}
