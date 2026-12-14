import { spawn } from 'node:child_process'

/** 视频探测结果。 */
export interface VideoProbe {
    /** 容器别名串，取自 ffmpeg Input 行（如 `mov,mp4,m4a,3gp,3g2,mj2`） */
    readonly container: string
    /** 视频编码名（ffmpeg 口径，如 h264、hevc、vp9） */
    readonly videoCodec: string
    /** 音频编码名；无音轨时为 null */
    readonly audioCodec: string | null
    /** 视频宽度，未解析到时为 0 */
    readonly width: number
    /** 视频高度，未解析到时为 0 */
    readonly height: number
    /** 时长毫秒，未解析到时为 0 */
    readonly durationMs: number
}

/** ffmpeg 探测线程的最长等待时间，避免损坏文件把请求挂死。 */
const probeTimeoutMs = 15_000

/**
 * 把 ffmpeg 的时长文本换算成毫秒。
 *
 * @param text 形如 `00:01:02.50` 的时长
 * @returns 毫秒；无法解析时返回 0
 */
export function parseFfmpegDuration(text: string): number {
    const match = /^(\d+):(\d{2}):(\d{2}(?:\.\d+)?)$/.exec(text.trim())
    if (!match) {
        return 0
    }
    const hours = Number(match[1])
    const minutes = Number(match[2])
    const seconds = Number(match[3])
    if (!Number.isFinite(hours) || !Number.isFinite(minutes) || !Number.isFinite(seconds)) {
        return 0
    }
    return Math.round((hours * 3600 + minutes * 60 + seconds) * 1000)
}

/**
 * 从 ffmpeg 的 stderr 输出解析容器与音视频流信息。
 *
 * 不依赖 ffprobe：`ffmpeg -i` 会把 Input 与 Stream 行写到 stderr，
 * 解析这些行已足够判断浏览器能否直接解码。
 *
 * @param stderr ffmpeg 的 stderr 文本
 * @returns 探测结果
 * @throws {Error} 文本中没有视频流时抛出
 */
export function parseFfmpegInput(stderr: string): VideoProbe {
    // ffmpeg 会把同一容器的全部别名一起打印，例如 `mov,mp4,m4a,3gp,3g2,mj2`。
    const containerMatch = /Input #0, ([^:]+?), from /.exec(stderr)
    const container = (containerMatch?.[1] ?? '').trim().toLowerCase()

    const durationMatch = /Duration: (\d+:\d{2}:\d{2}(?:\.\d+)?)/.exec(stderr)
    const durationMs = durationMatch ? parseFfmpegDuration(durationMatch[1] ?? '') : 0

    let videoCodec = ''
    let audioCodec: string | null = null
    let width = 0
    let height = 0
    for (const line of stderr.split(/\r?\n/)) {
        const streamMatch = /Stream #\d+:\d+[^:]*: (Video|Audio): ([A-Za-z0-9_]+)/.exec(line)
        if (!streamMatch) {
            continue
        }
        const kind = streamMatch[1]
        const codec = (streamMatch[2] ?? '').toLowerCase()
        if (kind === 'Video' && videoCodec === '') {
            videoCodec = codec
            // 只认「逗号 + 数字x数字 + 分隔符」的尺寸，避免把 (avc1 / 0x31637661) 当成分辨率。
            const sizeMatch = /,\s*(\d{2,5})x(\d{2,5})(?=[\s,[])/.exec(line)
            if (sizeMatch) {
                width = Number(sizeMatch[1])
                height = Number(sizeMatch[2])
            }
        } else if (kind === 'Audio' && audioCodec === null) {
            audioCodec = codec
        }
    }
    if (videoCodec === '') {
        throw new Error('未能解析到视频流，文件可能已损坏或不是视频')
    }
    return { container, videoCodec, audioCodec, width, height, durationMs }
}

/**
 * 构造 ffmpeg 探测参数。
 *
 * `-i` 只打印输入信息并以非 0 退出，因此探测结果完全来自 stderr。
 *
 * @param path 视频文件路径
 * @returns 参数列表
 */
function ffmpegProbeArgs(path: string): string[] {
    return ['-hide_banner', '-nostdin', '-i', path]
}

/**
 * 调用 ffmpeg 解析视频容器与编码。
 *
 * @param path 视频文件路径
 * @param ffmpegPath ffmpeg 可执行文件路径
 * @returns 探测结果
 * @throws {Error} ffmpeg 不存在、超时或输出中没有视频流时抛出
 */
export function probeVideoFile(path: string, ffmpegPath: string): Promise<VideoProbe> {
    return new Promise<VideoProbe>((resolve, reject) => {
        const child = spawn(ffmpegPath, ffmpegProbeArgs(path), {
            windowsHide: true,
            stdio: ['ignore', 'ignore', 'pipe'],
        })
        let stderr = ''
        let settled = false

        /**
         * 结束探测并清理定时器。
         *
         * @param error 失败原因
         * @returns 无
         */
        const finish = (error?: Error): void => {
            if (settled) {
                return
            }
            if (error) {
                settled = true
                clearTimeout(timer)
                reject(error)
                return
            }
            let probe: VideoProbe
            try {
                probe = parseFfmpegInput(stderr)
            } catch (caught) {
                settled = true
                clearTimeout(timer)
                reject(caught instanceof Error ? caught : new Error(String(caught)))
                return
            }
            settled = true
            clearTimeout(timer)
            resolve(probe)
        }

        const timer = setTimeout(() => {
            child.kill('SIGKILL')
            finish(new Error('视频探测超时'))
        }, probeTimeoutMs)

        child.stderr?.on('data', (chunk: Buffer) => {
            // 只保留尾部，避免损坏文件输出海量警告把内存吃满。
            stderr = `${stderr}${chunk.toString()}`.slice(-16_000)
        })
        child.on('error', (error: Error) => {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
                finish(new Error('未找到 ffmpeg，无法解析视频'))
                return
            }
            finish(error)
        })
        child.on('close', () => {
            // ffmpeg -i 正常退出码为 1，判断依据是能否解析出视频流。
            finish()
        })
    })
}
