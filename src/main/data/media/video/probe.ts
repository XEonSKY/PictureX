import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { delimiter, join } from 'node:path'

/** ffprobe-static 的模块形状（无自带类型，这里手写最小接口）。 */
interface FfprobeStaticModule {
    /** 当前平台对应的 ffprobe 绝对路径；未随包安装时为空 */
    readonly path: string | null
}

const requireFfprobeStatic = createRequire(import.meta.url)
const ffprobeStatic = requireFfprobeStatic('ffprobe-static') as FfprobeStaticModule

/** 视频探测结果。 */
export interface VideoProbe {
    /** 容器名（ffprobe format_name，如 `mov,mp4,m4a,3gp,3g2,mj2`） */
    readonly container: string
    /** 视频编码名（ffprobe 口径，如 h264、hevc、vp9） */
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

/** ffprobe 探测线程的最长等待时间，避免损坏文件把请求挂死。 */
const probeTimeoutMs = 15_000

/** 单次探测允许收集的 stdout 上限：异常文件不能无界占用主进程内存。 */
const maxProbeOutputBytes = 8 * 1024 * 1024

/** 视频探测的可注入运行参数（测试用）。 */
export interface ProbeVideoOptions {
    /** 允许收集的 stdout 字节上限，默认 8MB */
    readonly maxOutputBytes?: number
    /** 子进程工厂，默认使用 child_process.spawn */
    readonly spawnImpl?: typeof spawn
}

/**
 * 把 ffprobe 的秒数文本换算成毫秒。
 *
 * @param seconds 形如 `1.2345` 的秒数
 * @returns 毫秒；无法解析时返回 0
 */
export function parseFfprobeSeconds(seconds: string): number {
    const value = Number(seconds)
    if (!Number.isFinite(value) || value < 0) {
        return 0
    }
    return Math.round(value * 1000)
}

/** ffprobe JSON 输出的流形状（探测时只取需要的字段）。 */
interface FfprobeStream {
    readonly codec_type?: string
    readonly codec_name?: string
    readonly width?: number
    readonly height?: number
}

/** ffprobe JSON 输出的顶层形状。 */
interface FfprobeOutput {
    readonly streams?: readonly FfprobeStream[]
    readonly format?: {
        readonly format_name?: string
        readonly duration?: string
    }
}

/**
 * 解析 ffprobe `-of json` 输出。
 *
 * @param stdout ffprobe 的 stdout JSON 文本
 * @returns 探测结果
 * @throws {Error} 输出中没有视频流时抛出
 */
export function parseFfprobeOutput(stdout: string): VideoProbe {
    let parsed: FfprobeOutput
    try {
        parsed = JSON.parse(stdout) as FfprobeOutput
    } catch {
        throw new Error('ffprobe 输出不是合法 JSON')
    }
    const video = parsed.streams?.find((stream) => stream.codec_type === 'video')
    const audio = parsed.streams?.find((stream) => stream.codec_type === 'audio')
    if (!video) {
        throw new Error('未能解析到视频流，文件可能已损坏或不是视频')
    }
    return {
        container: (parsed.format?.format_name ?? '').toLowerCase(),
        videoCodec: (video.codec_name ?? '').toLowerCase(),
        audioCodec: audio?.codec_name ? audio.codec_name.toLowerCase() : null,
        width: video.width ?? 0,
        height: video.height ?? 0,
        durationMs: parseFfprobeSeconds(parsed.format?.duration ?? '0'),
    }
}

let cachedFfprobePath: string | null = null

/**
 * 解析 ffprobe 可执行文件路径。
 *
 * 优先 `PX_FFPROBE_PATH`（与 `PX_FFMPEG_PATH` 对齐的自定义路径），
 * 其次 PATH，最后 ffprobe-static 的内置二进制。
 *
 * @returns ffprobe 绝对路径
 * @throws {Error} 全部候选都不可用时抛出
 */
export function resolveFfprobePath(): string {
    if (cachedFfprobePath !== null) {
        return cachedFfprobePath
    }
    const custom = process.env['PX_FFPROBE_PATH']
    if (custom && existsSync(custom)) {
        cachedFfprobePath = custom
        return custom
    }
    const staticPath = ffprobeStatic.path
    if (staticPath && existsSync(staticPath)) {
        cachedFfprobePath = staticPath
        return staticPath
    }
    const name = process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe'
    for (const dir of (process.env['PATH'] ?? '').split(delimiter)) {
        if (dir.trim() === '') {
            continue
        }
        const candidate = join(dir, name)
        if (existsSync(candidate)) {
            cachedFfprobePath = candidate
            return candidate
        }
    }
    throw new Error('未找到 ffprobe，无法解析视频')
}

/** 探测结果缓存（含失败负缓存）：键为路径+大小+mtime，坏文件不会每次请求都重新 spawn。 */
const probeCache = new Map<
    string,
    { readonly probe?: VideoProbe; readonly error?: Error; readonly expiresAt: number }
>()
const probeCacheSuccessTtlMs = 5 * 60_000
const probeCacheFailureTtlMs = 30_000
const probeCacheLimit = 256

async function probeCacheKey(path: string): Promise<string> {
    try {
        const info = await stat(path)
        return `${path}:${String(info.size)}:${String(info.mtimeMs)}`
    } catch {
        return path
    }
}

/** ffprobe 同时运行的进程上限：并发探测多个视频时避免一次拉起大量子进程。 */
const maxConcurrentProbes = 2
/** 正在运行的 ffprobe 数量。 */
let activeProbes = 0
/** 等待空位的调用方；槽位释放时按先后顺序直接移交。 */
const probeWaiters: Array<() => void> = []

/**
 * 创建一次性释放句柄，重复调用不会多释放并发位。
 *
 * @returns 释放函数
 */
function createProbeSlotRelease(): () => void {
    let released = false
    return () => {
        if (released) {
            return
        }
        released = true
        releaseProbeSlot()
    }
}

/**
 * 归还一个 ffprobe 并发位并直接移交给下一个等待者。
 *
 * @returns 无
 */
function releaseProbeSlot(): void {
    const next = probeWaiters.shift()
    if (next) {
        // 槽位直接移交，activeProbes 保持不变。
        next()
        return
    }
    activeProbes = Math.max(0, activeProbes - 1)
}

/**
 * 尝试立即占用一个 ffprobe 并发位。
 *
 * @returns 释放函数；无空位时为 null
 */
function tryAcquireProbeSlot(): (() => void) | null {
    if (activeProbes >= maxConcurrentProbes) {
        return null
    }
    activeProbes += 1
    return createProbeSlotRelease()
}

/**
 * 等待一个 ffprobe 并发位。
 *
 * @returns 释放函数
 */
function waitForProbeSlot(): Promise<() => void> {
    return new Promise((resolve) => {
        probeWaiters.push(() => resolve(createProbeSlotRelease()))
    })
}

/** ffprobe 探测参数：JSON 输出 + 只取流与格式节（ffprobe 不识别 ffmpeg 的 -nostdin）。 */
function ffprobeArgs(path: string): string[] {
    return ['-hide_banner', '-show_streams', '-show_format', '-of', 'json', path]
}

/**
 * 调用 ffprobe 解析视频容器与编码。
 *
 * @param path 视频文件路径
 * @param ffprobePath ffprobe 可执行文件路径；缺省时自动解析
 * @param options 输出上限与子进程注入
 * @returns 探测结果
 * @throws {Error} ffprobe 不存在、超时、输出超限或输出中没有视频流时抛出
 */
export async function probeVideoFile(
    path: string,
    ffprobePath?: string,
    options: ProbeVideoOptions = {},
): Promise<VideoProbe> {
    const useCache = options.spawnImpl === undefined
    const cacheKey = useCache ? await probeCacheKey(path) : ''
    if (useCache) {
        const cached = probeCache.get(cacheKey)
        if (cached && cached.expiresAt > Date.now()) {
            if (cached.error) {
                throw cached.error
            }
            return cached.probe as VideoProbe
        }
        if (cached) {
            probeCache.delete(cacheKey)
        }
    }
    const binary = ffprobePath ?? resolveFfprobePath()
    const spawnImpl = options.spawnImpl ?? spawn
    const outputLimitBytes = options.maxOutputBytes ?? maxProbeOutputBytes
    // 全局限并发（1–2 路）：视频导入/滚动预览同时探测时排队，避免子进程风暴拖慢主进程。
    const immediateRelease = tryAcquireProbeSlot()
    const releaseSlot = immediateRelease ?? (await waitForProbeSlot())
    return new Promise<VideoProbe>((resolve, reject) => {
        const remember = (probe?: VideoProbe, error?: Error): void => {
            if (!useCache) {
                return
            }
            probeCache.delete(cacheKey)
            probeCache.set(cacheKey, {
                ...(probe ? { probe } : {}),
                ...(error ? { error } : {}),
                expiresAt: Date.now() + (error ? probeCacheFailureTtlMs : probeCacheSuccessTtlMs),
            })
            while (probeCache.size > probeCacheLimit) {
                const oldest = probeCache.keys().next().value
                if (oldest === undefined) {
                    break
                }
                probeCache.delete(oldest)
            }
        }
        let settled = false
        let stdout = ''
        let stdoutBytes = 0

        let child: ReturnType<typeof spawn>
        try {
            child = spawnImpl(binary, ffprobeArgs(path), {
                windowsHide: true,
                stdio: ['ignore', 'pipe', 'pipe'],
            })
        } catch (error) {
            releaseSlot()
            reject(error instanceof Error ? error : new Error(String(error)))
            return
        }

        const timer = setTimeout(() => {
            child.kill('SIGKILL')
            finish(new Error('视频探测超时'))
        }, probeTimeoutMs)

        /**
         * 结束探测、清理定时器并释放并发位。
         *
         * @param error 失败原因
         * @returns 无
         */
        const finish = (error?: Error): void => {
            if (settled) {
                return
            }
            settled = true
            clearTimeout(timer)
            releaseSlot()
            if (error) {
                remember(undefined, error)
                reject(error)
                return
            }
            try {
                const parsed = parseFfprobeOutput(stdout)
                remember(parsed)
                resolve(parsed)
            } catch (caught) {
                const failure = caught instanceof Error ? caught : new Error(String(caught))
                remember(undefined, failure)
                reject(failure)
            }
        }

        child.stdout?.on('data', (chunk: Buffer) => {
            if (settled) {
                return
            }
            stdoutBytes += chunk.byteLength
            if (stdoutBytes > outputLimitBytes) {
                child.kill('SIGKILL')
                finish(new Error(`ffprobe 输出超过 ${String(outputLimitBytes)} 字节上限`))
                return
            }
            stdout = `${stdout}${chunk.toString()}`
        })
        child.on('error', (error: Error) => {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
                finish(new Error('未找到 ffprobe，无法解析视频'))
                return
            }
            finish(error)
        })
        child.on('close', (code: number) => {
            if (code !== 0 && stdout === '') {
                finish(new Error(`ffprobe 退出码 ${String(code)}，文件可能已损坏`))
                return
            }
            finish()
        })
    })
}
