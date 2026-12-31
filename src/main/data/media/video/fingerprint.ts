import { createHash } from 'node:crypto'
import { join } from 'node:path'

/** 默认转码视频参数：libopenh264、4M 目标码率，并统一到 8 位 yuv420p。内置 LGPL 构建不含 libx264。 */
export const transcodeVideoArgs: readonly string[] = [
    '-c:v',
    'libopenh264',
    '-b:v',
    '4M',
    '-maxrate',
    '4M',
    '-bufsize',
    '8M',
    '-pix_fmt',
    'yuv420p',
]

/** 转码音频参数；无音轨的源改用 `-an`。 */
export const transcodeAudioArgs: readonly string[] = ['-c:a', 'aac', '-b:a', '128k']

/** 容器参数：moov 前置，保证边下边播。 */
export const transcodeContainerArgs: readonly string[] = ['-movflags', '+faststart']

/** 转码缓存目录名，位于引擎数据目录 `cache/` 下。 */
const transcodeCacheDirName = join('video', 'transcode')

/**
 * 计算转码参数指纹。
 *
 * 参数变化后旧缓存自然失效，不需要额外版本号。传入 `encoderName` 时编码器名
 * 会一并参与哈希：换用硬件编码后参数与编码器都不同，不会命中旧的软件编码缓存。
 *
 * @param args 转码参数（不含输入输出路径）
 * @param encoderName 所选编码器名，可选；不传时只对参数取指纹
 * @returns 16 位十六进制指纹
 */
export function transcodeFingerprint(args: readonly string[], encoderName?: string): string {
    const seed =
        encoderName === undefined
            ? args.join('\u0000')
            : `${encoderName}\u0000${args.join('\u0000')}`
    return createHash('sha256').update(seed).digest('hex').slice(0, 16)
}

/**
 * 构造完整的转码参数。
 *
 * @param options 输入输出与格式选项
 * @returns ffmpeg 参数列表
 */
export function buildTranscodeArgs(options: {
    /** 源文件绝对路径 */
    readonly sourcePath: string
    /** 临时输出路径 */
    readonly targetPath: string
    /** 源是否有音轨 */
    readonly hasAudio: boolean
    /** 是否把进度写到 stdout */
    readonly reportProgress: boolean
    /** 视频编码参数；不传时用软件编码参数，便于按需换用硬件编码器 */
    readonly videoArgs?: readonly string[]
}): string[] {
    const args = ['-y', '-hide_banner', '-loglevel', 'error', '-nostdin', '-i', options.sourcePath]
    args.push(...(options.videoArgs ?? transcodeVideoArgs))
    args.push(...(options.hasAudio ? transcodeAudioArgs : ['-an']))
    args.push(...transcodeContainerArgs)
    if (options.reportProgress) {
        // 进度写 stdout，人类可读日志仍留在 stderr，二者互不干扰。
        args.push('-progress', 'pipe:1', '-nostats')
    }
    args.push(options.targetPath)
    return args
}

/**
 * 计算转码缓存文件名。
 *
 * @param sha256 源文件内容哈希（或等价的稳定标识）
 * @param fingerprint 参数指纹
 * @returns 形如 `<sha256>-<指纹>.mp4` 的文件名
 */
export function transcodeCacheFileName(sha256: string, fingerprint: string): string {
    return `${sha256}-${fingerprint}.mp4`
}

/**
 * 计算转码缓存文件绝对路径。
 *
 * @param cacheRoot 引擎缓存根目录（数据目录下的 `cache`）
 * @param sha256 源文件内容哈希
 * @param fingerprint 参数指纹
 * @returns 缓存文件绝对路径
 */
export function transcodeCachePath(cacheRoot: string, sha256: string, fingerprint: string): string {
    return join(cacheRoot, transcodeCacheDirName, transcodeCacheFileName(sha256, fingerprint))
}
