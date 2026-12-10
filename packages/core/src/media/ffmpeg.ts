import { statSync } from 'node:fs'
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

/**
 * 解析 ffmpeg 可执行文件路径。
 *
 * 独立成模块：`ffmpeg-static` 只提供路径字符串，没必要和 sharp 的图像编解码
 * 一起被引擎启动路径加载。
 *
 * @returns 可执行文件路径
 */
export function resolveFfmpegPath(): string {
    const override = process.env['PX_FFMPEG_PATH']
    if (override !== undefined && override.trim() !== '') {
        return override.trim()
    }
    /*
     * 内置 ffmpeg-static 在部分环境里下载不完整，Windows 起进程会直接报 EFTYPE，
     * 连带视频探测、缩略图与转码全部失效。系统装了 ffmpeg 时优先用它。
     */
    return findOnPath('ffmpeg') ?? ffmpegStatic ?? 'ffmpeg'
}
