import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

process.env['ELECTRON_MIRROR'] ??= 'https://npmmirror.com/mirrors/electron/'
process.env['ELECTRON_BUILDER_BINARIES_MIRROR'] ??=
    'https://npmmirror.com/mirrors/electron-builder-binaries/'
process.env['CSC_IDENTITY_AUTO_DISCOVERY'] ??= 'false'

const require = createRequire(join(import.meta.dirname, '..', 'apps', 'desktop', 'package.json'))
const cli = require.resolve('electron-builder/cli.js')

/**
 * 解析发布仓库。
 *
 * 优先使用 CI 注入的 GITHUB_REPOSITORY，本地回落到 package.json 的 repository 字段。
 *
 * @returns 仓库 owner 与名称
 */
function resolveRepository(): { owner: string; name: string } {
    const fromEnv = process.env['GITHUB_REPOSITORY']?.trim()
    if (fromEnv && /^[^/]+\/[^/]+$/.test(fromEnv)) {
        const [owner, name] = fromEnv.split('/') as [string, string]
        return { owner, name }
    }

    const packagePath = join(import.meta.dirname, '..', 'package.json')
    const pkg: unknown = JSON.parse(readFileSync(packagePath, 'utf8'))
    const repository =
        typeof pkg === 'object' && pkg !== null && 'repository' in pkg ? pkg.repository : null
    const url =
        typeof repository === 'string'
            ? repository
            : typeof repository === 'object' && repository !== null && 'url' in repository
              ? String(repository.url)
              : ''
    const match = /github\.com[:/]+([^/]+)\/([^/]+?)(?:\.git)?$/i.exec(url)
    if (!match?.[1] || !match[2]) {
        throw new Error('无法确定发布仓库：请设置 GITHUB_REPOSITORY 或 package.json 的 repository')
    }
    return { owner: match[1], name: match[2] }
}

const args = ['--config', 'apps/desktop/electron-builder.yml', ...process.argv.slice(2)]
const repository = resolveRepository()

// 更新源固定为 GitHub Releases：app-update.yml 随包写入 owner/repo，
// 发布只需仓库本身存在，不再依赖站点目录或环境变量。
args.push(
    '--publish',
    'never',
    '--config.publish.provider=github',
    `--config.publish.owner=${repository.owner}`,
    `--config.publish.repo=${repository.name}`,
)

const hostPlatform =
    process.platform === 'win32' ? 'win' : process.platform === 'darwin' ? 'mac' : 'linux'
const targetPlatform = args.includes('--win')
    ? 'win'
    : args.includes('--mac')
      ? 'mac'
      : args.includes('--linux')
        ? 'linux'
        : hostPlatform
const electronDist = join(dirname(require.resolve('electron/package.json')), 'dist')

if (
    targetPlatform === hostPlatform &&
    existsSync(electronDist) &&
    !args.some((argument) => argument.includes('electronDist'))
) {
    args.push(`--config.electronDist=${electronDist}`)
}

const child = spawn(process.execPath, [cli, ...args], {
    stdio: 'inherit',
    env: process.env,
})

child.on('exit', (code) => {
    process.exit(code ?? 1)
})

child.on('error', (error: Error) => {
    console.error(`[desktop] electron-builder 启动失败：${error.message}`)
    process.exit(1)
})
