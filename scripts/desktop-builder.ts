import { spawn } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'

// Electron 与 electron-builder 二进制镜像由环境变量控制（开发者可在 .npmrc 或 CI 中设置）；
// 脚本不再硬编码国内镜像，避免非国内环境多余延迟。
process.env['CSC_IDENTITY_AUTO_DISCOVERY'] ??= 'false'

const require = createRequire(join(import.meta.dirname, '..', 'package.json'))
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

/**
 * 清理残缺的签名环境变量。
 *
 * electron-builder 把「空字符串」与「未设置」区别对待：mac 侧只要 CSC_LINK 非 null
 * 就走签名流程（空路径必然失败），公证侧只要 APPLE_ID 系列任一变量有值就要求其余变量齐全。
 * 这里把空值与残缺值清掉，让「没有证书」与「没有设置」表现一致。
 */
function pruneSigningEnv(): void {
    // 本地打包永不使用证书：只有 GitHub Actions 发布流水线可以通过 secrets 注入签名材料。
    // 即使本机残留 CSC_LINK / WIN_CSC_LINK 等环境变量，也在启动 electron-builder 前清掉。
    if (process.env['GITHUB_ACTIONS'] !== 'true') {
        for (const name of [
            'CSC_LINK',
            'CSC_KEY_PASSWORD',
            'WIN_CSC_LINK',
            'WIN_CSC_KEY_PASSWORD',
            'MAC_CSC_LINK',
            'MAC_CSC_KEY_PASSWORD',
            'APPLE_ID',
            'APPLE_APP_SPECIFIC_PASSWORD',
            'APPLE_TEAM_ID',
            'APPLE_API_KEY',
            'APPLE_API_KEY_ID',
            'APPLE_API_ISSUER',
            'APPLE_KEYCHAIN',
            'APPLE_KEYCHAIN_PROFILE',
        ]) {
            delete process.env[name]
        }
        return
    }
    for (const name of [
        'CSC_LINK',
        'CSC_KEY_PASSWORD',
        'WIN_CSC_LINK',
        'WIN_CSC_KEY_PASSWORD',
        'MAC_CSC_LINK',
        'MAC_CSC_KEY_PASSWORD',
        'APPLE_ID',
        'APPLE_APP_SPECIFIC_PASSWORD',
        'APPLE_TEAM_ID',
        'APPLE_API_KEY',
        'APPLE_API_KEY_ID',
        'APPLE_API_ISSUER',
        'APPLE_KEYCHAIN',
        'APPLE_KEYCHAIN_PROFILE',
    ]) {
        const value = process.env[name]
        if (value === undefined || value.length === 0) {
            delete process.env[name]
        }
    }
    // 公证要求三个变量齐全：只给了一部分时 electron-builder 会直接报错，宁可当作没配。
    const appleVars = ['APPLE_ID', 'APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_TEAM_ID']
    if (!appleVars.every((name) => (process.env[name] ?? '').length > 0)) {
        for (const name of appleVars) {
            delete process.env[name]
        }
    }
}

/** 是否配置了代码签名证书。 */
function hasSigningCertificate(): boolean {
    return (process.env['CSC_LINK'] ?? '').length > 0
}

/** 是否配置了 macOS 公证材料。 */
function hasNotarization(): boolean {
    return ['APPLE_ID', 'APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_TEAM_ID'].every(
        (name) => (process.env[name] ?? '').length > 0,
    )
}

const args = ['--config', 'electron-builder.yml', ...process.argv.slice(2)]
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

// 签名材料就绪时再打开签名相关的加固项（BLD-07）：
// - asar 完整性校验要求随包嵌入签名，未签名时开启会让应用无法启动；
// - 公证需要 Apple 凭据齐全，缺任一项都会让打包直接失败。
pruneSigningEnv()
if (hasSigningCertificate()) {
    args.push('--config.electronFuses.enableEmbeddedAsarIntegrityValidation=true')
}
if (hasNotarization()) {
    args.push('--config.mac.notarize=true')
}

const child = spawn(process.execPath, [cli, ...args], {
    stdio: 'inherit',
    env: process.env,
})

/** 目标平台需要保留的 ffprobe 二进制相对路径。 */
function keepFfprobeRelativePath(platform: string): string {
    if (platform === 'win') return join('win32', 'x64', 'ffprobe.exe')
    if (platform === 'mac') return join('darwin', 'arm64', 'ffprobe')
    return join('linux', 'x64', 'ffprobe')
}

/**
 * 打包后裁剪 ffprobe-static：只保留目标平台二进制，删除其它 os/cpu 文件。
 *
 * @param platform 目标平台（win/mac/linux）
 * @returns 删除的文件数
 */
function pruneFfprobeBinaries(platform: string): number {
    const roots =
        platform === 'win'
            ? [
                  join(
                      process.env['PX_PACKAGE_DIR']
                          ? resolve(import.meta.dirname, '..', process.env['PX_PACKAGE_DIR'])
                          : join(import.meta.dirname, '..', 'dist', 'desktop', 'win-unpacked'),
                      'resources',
                  ),
              ]
            : platform === 'linux'
              ? [join(import.meta.dirname, '..', 'dist', 'desktop', 'linux-unpacked', 'resources')]
              : [
                    join(
                        import.meta.dirname,
                        '..',
                        'dist',
                        'desktop',
                        'mac-arm64',
                        'PictureX.app',
                        'Contents',
                        'Resources',
                    ),
                    join(
                        import.meta.dirname,
                        '..',
                        'dist',
                        'desktop',
                        'mac',
                        'PictureX.app',
                        'Contents',
                        'Resources',
                    ),
                ]
    const keep = keepFfprobeRelativePath(platform)
    const keepDirectory = dirname(keep)
    let removed = 0
    for (const resources of roots) {
        const binDir = join(resources, 'app.asar.unpacked', 'node_modules', 'ffprobe-static', 'bin')
        if (!existsSync(binDir)) {
            continue
        }
        for (const os of readdirSync(binDir, { withFileTypes: true })) {
            if (!os.isDirectory()) continue
            for (const arch of readdirSync(join(binDir, os.name), { withFileTypes: true })) {
                if (!arch.isDirectory()) continue
                const relative = join(os.name, arch.name)
                if (relative === keepDirectory) continue
                const target = join(binDir, relative)
                rmSync(target, { recursive: true, force: true })
                removed += 1
            }
            const archLeft = readdirSync(join(binDir, os.name))
            if (archLeft.length === 0) {
                rmSync(join(binDir, os.name), { recursive: true, force: true })
            }
        }
    }
    return removed
}

child.on('close', (code) => {
    process.exitCode = code ?? 1
    if (code === 0) {
        try {
            const pruned = pruneFfprobeBinaries(targetPlatform)
            console.log(
                `[desktop] ffprobe-static 已裁剪 ${String(pruned)} 个非目标平台目录（${targetPlatform}）`,
            )
        } catch (error) {
            console.error(
                `[desktop] ffprobe-static 裁剪失败：${error instanceof Error ? error.message : String(error)}`,
            )
            process.exitCode = 1
        }
    }
})

child.on('error', (error: Error) => {
    console.error(`[desktop] electron-builder failed to start: ${error.message}`)
    process.exit(1)
})
