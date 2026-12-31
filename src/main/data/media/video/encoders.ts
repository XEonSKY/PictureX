import { spawn } from 'node:child_process'
import { transcodeVideoArgs } from './fingerprint'

/** 视频编码器候选：名字、ffmpeg 参数、是否硬件、厂商标识。 */
export interface VideoEncoderChoice {
    /** ffmpeg 编码器名，如 `h264_nvenc`、`libopenh264` */
    name: string
    /** 视频编码参数（不含输入输出路径） */
    args: readonly string[]
    /** 是否使用硬件编码 */
    hardware: boolean
    /** 编码器厂商 */
    vendor: 'nvidia' | 'intel' | 'amd' | 'software'
}

/** 首选软件编码器：内置 LGPL ffmpeg 始终提供 libopenh264，作为最终回退目标。 */
export const softwareEncoder: VideoEncoderChoice = {
    name: 'libopenh264',
    args: transcodeVideoArgs,
    hardware: false,
    vendor: 'software',
}

/** Windows Media Foundation H.264 候选；仅 Windows 构建的 ffmpeg 列出。 */
const mediaFoundationEncoder: VideoEncoderChoice = {
    name: 'h264_mf',
    args: ['-c:v', 'h264_mf', '-rate_control', 'quality', '-quality', '70', '-pix_fmt', 'yuv420p'],
    hardware: false,
    vendor: 'software',
}

/** libx264 候选；仅用户通过 `PX_FFMPEG_PATH` 指向带 libx264 的 ffmpeg 时才可用。 */
const libx264Encoder: VideoEncoderChoice = {
    name: 'libx264',
    args: ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p'],
    hardware: false,
    vendor: 'software',
}

/** 非硬件编码器优先级：h264_mf → libopenh264 → libx264。 */
const softwarePriority: readonly VideoEncoderChoice[] = [
    mediaFoundationEncoder,
    softwareEncoder,
    libx264Encoder,
]

/** 硬件编码器参数表：保守取值，兼容性优先。 */
const hardwareEncoders: Readonly<Record<string, VideoEncoderChoice>> = {
    h264_nvenc: {
        name: 'h264_nvenc',
        args: [
            '-c:v',
            'h264_nvenc',
            '-preset',
            'p5',
            '-tune',
            'hq',
            '-rc',
            'vbr',
            '-cq',
            '20',
            '-b:v',
            '0',
            '-pix_fmt',
            'yuv420p',
        ],
        hardware: true,
        vendor: 'nvidia',
    },
    h264_qsv: {
        name: 'h264_qsv',
        args: [
            '-c:v',
            'h264_qsv',
            '-preset',
            'medium',
            '-global_quality',
            '20',
            '-pix_fmt',
            'nv12',
        ],
        hardware: true,
        vendor: 'intel',
    },
    h264_amf: {
        name: 'h264_amf',
        args: [
            '-c:v',
            'h264_amf',
            '-quality',
            'balanced',
            '-rc',
            'cqp',
            '-qp_i',
            '20',
            '-qp_p',
            '22',
            '-pix_fmt',
            'yuv420p',
        ],
        hardware: true,
        vendor: 'amd',
    },
}

/** 全部视频编码器（硬件与软件）的参数集合；缓存清理需要按每种编码器各算一份指纹。 */
export const videoEncoderArgSets: readonly (readonly string[])[] = [
    ...Object.values(hardwareEncoders).map((encoder) => encoder.args),
    ...softwarePriority.map((encoder) => encoder.args),
]

/** 未指定偏好时的硬件编码器优先级：nvenc → qsv → amf。 */
const hardwarePriority: readonly string[] = ['h264_nvenc', 'h264_qsv', 'h264_amf']

/** 编码器列表缓存：同一 ffmpeg 路径在进程内只执行一次。 */
const encoderCache = new Map<string, Promise<Set<string>>>()

/** 执行 `ffmpeg -encoders` 的默认执行器。 */
function runEncoderListing(ffmpegPath: string): Promise<string> {
    return new Promise<string>((resolve, reject) => {
        const child = spawn(ffmpegPath, ['-hide_banner', '-encoders'], {
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe'],
        })
        let output = ''
        let settled = false
        const timer = setTimeout(() => {
            finish(new Error('编码器检测超时'))
        }, 10_000)

        /**
         * 结束检测并清理定时器。
         *
         * @param error 失败原因；成功时不传
         * @returns 无
         */
        function finish(error?: Error): void {
            if (settled) {
                return
            }
            settled = true
            clearTimeout(timer)
            if (error) {
                child.kill('SIGKILL')
                reject(error)
                return
            }
            resolve(output)
        }

        // -encoders 写 stdout，部分构建写 stderr，两边都要收集。
        child.stdout?.on('data', (chunk: Buffer) => {
            output = `${output}${chunk.toString()}`
        })
        child.stderr?.on('data', (chunk: Buffer) => {
            output = `${output}${chunk.toString()}`
        })
        child.on('error', (error: Error) => {
            finish(
                (error as NodeJS.ErrnoException).code === 'ENOENT'
                    ? new Error('未找到 ffmpeg，无法检测视频编码器')
                    : error,
            )
        })
        child.on('close', () => {
            finish()
        })
    })
}

/**
 * 解析 `ffmpeg -encoders` 的输出。
 *
 * 只收集形如 `V....D libopenh264 ...` 的编码器行，表头与说明行不参与解析。
 *
 * @param text ffmpeg 的编码器列表文本
 * @returns 出现的编码器名集合
 */
export function parseEncoderListing(text: string): Set<string> {
    const names = new Set<string>()
    for (const line of text.split(/\r?\n/)) {
        // 首个字符是类型（V/A/S），随后 5 位列标志，再是编码器名。
        const match = /^\s{0,4}[VAS][.A-Za-z]{5}\s+([A-Za-z0-9_]+)(?:\s|$)/.exec(line)
        if (!match) {
            continue
        }
        const name = match[1]
        if (name) {
            names.add(name)
        }
    }
    return names
}

/**
 * 检测 ffmpeg 可用的视频编码器。
 *
 * 结果按 ffmpeg 路径在进程内缓存一次；检测失败时不阻断转码，返回空集合，
 * 由 {@link selectVideoEncoder} 回退到软件编码。
 *
 * @param ffmpegPath ffmpeg 可执行文件路径
 * @param runner 可注入的执行器，便于测试时避免真的启动 ffmpeg
 * @returns 可用编码器名集合
 */
export function detectAvailableEncoders(
    ffmpegPath: string,
    runner: (path: string) => Promise<string> = runEncoderListing,
): Promise<Set<string>> {
    const cached = encoderCache.get(ffmpegPath)
    if (cached) {
        return cached
    }
    const task = runner(ffmpegPath)
        .then((text) => parseEncoderListing(text))
        .catch(() => new Set<string>())
    encoderCache.set(ffmpegPath, task)
    return task
}

/**
 * 清空编码器检测缓存，仅用于测试。
 *
 * @returns 无
 */
export function clearEncoderCache(): void {
    encoderCache.clear()
}

/**
 * 按可用性与偏好选择视频编码器。
 *
 * 优先级：用户偏好（可用时）→ nvenc → qsv → amf → h264_mf → libopenh264 → libx264。
 * 不可用的硬件编码器不会被选中，因此不会出现「声称硬件、实际失败」的情况。
 *
 * @param available 可用编码器名集合
 * @param preference 用户偏好，可传编码器名（`h264_nvenc`）或厂商别名（`nvidia`）
 * @returns 选中的编码器；没有可用硬件与其它软件编码器时返回 {@link softwareEncoder}
 */
export function selectVideoEncoder(
    available: ReadonlySet<string>,
    preference?: string,
): VideoEncoderChoice {
    const preferred = normalizePreference(preference)
    if (preferred === 'software') {
        return softwarePriority.find((choice) => available.has(choice.name)) ?? softwareEncoder
    }
    if (preferred) {
        const choice = [...Object.values(hardwareEncoders), ...softwarePriority].find(
            (candidate) => candidate.name === preferred,
        )
        if (choice && available.has(choice.name)) {
            return choice
        }
        if (preferred === softwareEncoder.name) {
            return softwareEncoder
        }
    }
    for (const name of hardwarePriority) {
        const choice = hardwareEncoders[name]
        if (choice && available.has(name)) {
            return choice
        }
    }
    return softwarePriority.find((choice) => available.has(choice.name)) ?? softwareEncoder
}

/**
 * 把偏好字符串归一成编码器名。
 *
 * @param preference 用户偏好
 * @returns 编码器名；无法识别时返回 null
 */
function normalizePreference(preference: string | undefined): string | null {
    if (preference === undefined) {
        return null
    }
    const text = preference.trim().toLowerCase()
    if (text === '') {
        return null
    }
    const aliases: Readonly<Record<string, string>> = {
        nvidia: 'h264_nvenc',
        nvenc: 'h264_nvenc',
        intel: 'h264_qsv',
        qsv: 'h264_qsv',
        amd: 'h264_amf',
        amf: 'h264_amf',
        software: 'software',
        x264: 'libx264',
        openh264: 'libopenh264',
        mf: 'h264_mf',
    }
    return aliases[text] ?? text
}
