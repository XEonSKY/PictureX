import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const repoRoot = resolve(import.meta.dirname, '..')

/**
 * 收集根工作区与 apps/packages 下全部 package.json。
 *
 * 版本需要整体同步，新增工作区包后不再修改本脚本；
 * 只返回实际存在的文件，避免再次出现已删除包的死引用。
 *
 * @returns 相对仓库根的 package.json 路径列表
 */
function collectPackageFiles(): string[] {
    const files = ['package.json']
    for (const group of ['apps', 'packages']) {
        const groupDir = join(repoRoot, group)
        if (!existsSync(groupDir)) {
            continue
        }
        for (const entry of readdirSync(groupDir, { withFileTypes: true })) {
            if (!entry.isDirectory()) {
                continue
            }
            const relative = `${group}/${entry.name}/package.json`
            if (existsSync(join(repoRoot, relative))) {
                files.push(relative)
            }
        }
    }
    return files
}

const args = process.argv.slice(2)
const versionIndex = args.indexOf('--version')
const rawVersion =
    versionIndex >= 0 && args[versionIndex + 1]
        ? args[versionIndex + 1]
        : (process.env['GITHUB_REF_NAME'] ?? '').replace(/^v/, '')
const version = rawVersion?.replace(/^v/, '')

if (!version) {
    console.error('用法：node scripts/sync-version.ts --version <版本号>')
    process.exit(1)
}

if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
    console.error(`版本号不合法：${version}`)
    process.exit(1)
}

for (const file of collectPackageFiles()) {
    const filePath = join(repoRoot, file)
    const json = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>
    json['version'] = version
    writeFileSync(filePath, `${JSON.stringify(json, null, 4)}\n`)
    console.log(`[version] ${file} -> ${version}`)
}
