import { existsSync, statSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { delimiter, join } from 'node:path'
import ffmpegStatic from 'ffmpeg-static'

/**
 * 在 PATH 中查找可执行文件。
 *
 * @param name 可执行文件名（不含扩展名）
 * @returns 绝对路径；未找到返回 null
 */
function findOnPath(name: string): string | null {
    const dirs = (process.env['PATH'] ?? '').split(delimiter)
    const file = process.platform === 'win32' ? `${name}.exe` : name
    for (const dir of dirs) {
        if (dir.trim() === '') {
            continue
        }
        const candidate = join(dir, file)
        try {
            if (statSync(candidate).isFile()) {
                return candidate
            }
        } catch {
            // 目录不可读或文件不存在：继续找下一个。
        }
    }
    return null
}

/** 记住首次验证通过的可执行文件，避免每次探测都起进程。 */
let cachedFfmpegPath: string | null = null

/**
 * 判断一个候选文件能否真正作为 ffmpeg 执行。
 *
 * 只看文件存在不够：下载不完整的 `ffmpeg-static` 或 Windows 应用执行别名
 * 可能是一个坏的 PE，spawn 时才报 EFTYPE。这里实际跑一次 `-version` 验证。
 *
 * @param candidate 候选路径
 * @returns 可执行时为 true
 */
function isUsableFfmpeg(candidate: string): boolean {
    try {
        if (!existsSync(candidate) || !statSync(candidate).isFile()) {
            return false
        }
        const result = spawnSync(candidate, ['-version'], {
            timeout: 4000,
            windowsHide: true,
            stdio: 'ignore',
        })
        return result.status === 0
    } catch {
        return false
    }
}

/**
 * 解析 ffmpeg 可执行文件路径。
 *
 * 优先使用显式覆盖；其次系统 PATH 与常见安装位置；最后才退回打包的
 * `ffmpeg-static`。每个候选都会实际执行一次 `-version` 校验，避免把损坏的
 * 二进制交给 spawn 后报 EFTYPE。
 *
 * 独立成模块：`ffmpeg-static` 只提供路径字符串，没必要和 sharp 的图像编解码
 * 一起被引擎启动路径加载。
 *
 * @returns 可执行文件路径
 */
export function resolveFfmpegPath(): string {
    if (cachedFfmpegPath !== null) {
        return cachedFfmpegPath
    }
    const override = process.env['PX_FFMPEG_PATH']?.trim()
    const bundled = ffmpegStatic ?? null
    const bundledUnpacked = bundled?.replace('app.asar', 'app.asar.unpacked') ?? null
    const candidates = [
        ...(override ? [override] : []),
        findOnPath('ffmpeg'),
        'C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe',
        'C:\\ffmpeg\\bin\\ffmpeg.exe',
        bundledUnpacked,
        bundled,
    ].filter((value): value is string => Boolean(value))
    for (const candidate of candidates) {
        if (isUsableFfmpeg(candidate)) {
            cachedFfmpegPath = candidate
            return candidate
        }
    }
    cachedFfmpegPath = override ?? bundled ?? 'ffmpeg'
    return cachedFfmpegPath
}
