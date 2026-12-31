/**
 * 构建并收集 Windows 原生随包文件：资源管理器缩略图组件与安装助手。
 *
 * 产物位于 `dist/native/thumbnail`，由 electron-builder 通过 extraResources
 * 复制到安装目录的 `resources/thumbnail`。Rust 构建目录固定在 `dist/cache`，
 * 不污染 `native/` 源码目录。
 */
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

/** 仓库根目录。 */
const repoRoot = resolve(import.meta.dirname, '..')

/**
 * 定位 cargo：优先 PX_CARGO_PATH 覆盖，其次 rustup 的默认安装目录，最后 PATH。
 *
 * @returns cargo 可执行文件路径或命令名
 */
function resolveCargoExecutable(): string {
    const fromEnv = process.env['PX_CARGO_PATH']?.trim()
    if (fromEnv) {
        return fromEnv
    }
    const rustupCargo = join(
        homedir(),
        '.cargo',
        'bin',
        process.platform === 'win32' ? 'cargo.exe' : 'cargo',
    )
    if (existsSync(rustupCargo)) {
        return rustupCargo
    }
    return 'cargo'
}

/**
 * 构建 Windows 安装助手并收集兜底图标到 `dist/native/thumbnail`。
 *
 * 资源管理器缩略图交给系统处理器，自研部分只保留安装/卸载助手与静态图标。
 * 非 Windows 平台直接跳过。
 *
 * @returns 无
 */
export function ensureNativeThumbnail(): void {
    if (process.platform !== 'win32') {
        return
    }
    const manifest = join(repoRoot, 'native', 'thumbnail', 'Cargo.toml')
    const targetDir = join(repoRoot, 'dist', 'cache', 'cargo-thumbnail')
    const result = spawnSync(
        resolveCargoExecutable(),
        ['build', '--release', '--manifest-path', manifest, '--bin', 'picturex-setup'],
        {
            cwd: repoRoot,
            stdio: 'inherit',
            env: { ...process.env, CARGO_TARGET_DIR: targetDir },
        },
    )
    if (result.error) {
        throw new Error(`Rust 安装助手构建失败：${result.error.message}`)
    }
    if (result.status !== 0) {
        throw new Error(`Rust 安装助手构建失败（退出码 ${String(result.status ?? -1)}）`)
    }
    const outputDir = join(repoRoot, 'dist', 'native', 'thumbnail')
    rmSync(outputDir, { recursive: true, force: true })
    mkdirSync(outputDir, { recursive: true })
    const artifacts = [
        { name: 'picturex-setup.exe', source: join(targetDir, 'release', 'picturex-setup.exe') },
        // 静态 DefaultIcon 兜底图标：图片 16823、视频 16825。
        { name: 'fallback.ico', source: join(repoRoot, 'native', 'thumbnail', 'fallback.ico') },
        { name: 'video.ico', source: join(repoRoot, 'native', 'thumbnail', 'video.ico') },
    ]
    for (const { name, source } of artifacts) {
        if (!existsSync(source)) {
            throw new Error(`找不到 Rust 构建产物：${source}`)
        }
        copyFileSync(source, join(outputDir, name))
    }
    console.log(`[native] 已收集安装助手与兜底图标 -> ${outputDir}`)
}
