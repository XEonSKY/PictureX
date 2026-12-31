import { spawn } from 'node:child_process'
import { stat } from 'node:fs/promises'
import { resolveFfmpegPath } from '../ffmpeg'

/** 视频探测结果。 */
export interface VideoProbe {
    /** 容器名（ffmpeg 报告的格式名，如 `mov,mp4,m4a,3gp,3g2,mj2`） */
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

/** ffmpeg 探测进程的最长等待时间，避免损坏文件把请求挂死。 */
const probeTimeoutMs = 15_000

/** 单次探测允许收集的输出上限：异常文件不能无界占用主进程内存。 */
const maxProbeOutputBytes = 8 * 1024 * 1024

/** 视频探测的可注入运行参数（测试用）。 */
export interface ProbeVideoOptions {
    /** 允许收集的输出字节上限，默认 8MB */
    readonly maxOutputBytes?: number
    /** 子进程工厂，默认使用 child_process.spawn */
    readonly spawnImpl?: typeof spawn
}

/** 匹配 Input 行的容器格式名列表。 */
const inputLinePattern = /^Input #0,\s*(.+?),\s*from\s/m

/** 匹配 Duration 行的时分秒。 */
const durationPattern = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/

/** 匹配流信息行：流类型与编码名。 */
const streamPattern = /^\s*Stream #0:\d+(?:\[[^\]]*\])?(?:\([^)]*\))?:\s*(Video|Audio):\s*([^,\s]+)/

/** 匹配分辨率（宽x高）。 */
const resolutionPattern = /\b(\d{2,5})x(\d{2,5})\b/

/**
 * 把时分秒换算成毫秒。
 *
 * @param hours 小时文本
 * @param minutes 分钟文本
 * @param seconds 秒文本（可带小数）
 * @returns 毫秒
 */
function durationToMs(hours: string, minutes: string, seconds: string): number {
    const secondsValue = Number(seconds)
    if (!Number.isFinite(secondsValue) || secondsValue < 0) {
        return 0
    }
    const hoursValue = Number(hours)
    const minutesValue = Number(minutes)
    if (!Number.isFinite(hoursValue) || !Number.isFinite(minutesValue)) {
        return 0
    }
    return Math.round((hoursValue * 3600 + minutesValue * 60 + secondsValue) * 1000)
}

/**
 * 解析 `ffmpeg -hide_banner -i <file>` 的 stderr 输出。
 *
 * ffmpeg 不支持类似 `ffprobe -of json` 的结构化输出，这里从固定格式的
 * 流信息文本中提取容器、编码、分辨率与时长；直接复用随包分发的 ffmpeg，
 * 不再单独携带一份 ffprobe 二进制。
 *
 * @param output ffmpeg 的 stderr 文本
 * @returns 探测结果
 * @throws {Error} 输出中没有输入信息或视频流时抛出
 */
export function parseFfmpegProbeOutput(output: string): VideoProbe {
    const inputLine = inputLinePattern.exec(output)
    const container = inputLine?.[1]?.trim().toLowerCase() ?? ''
    if (container === '') {
        throw new Error('ffmpeg 输出中没有视频信息')
    }
    let videoCodec = ''
    let audioCodec: string | null = null
    let width = 0
    let height = 0
    for (const line of output.split(/\r?\n/)) {
        if (!line.includes('Stream #0:')) {
            continue
        }
        const match = streamPattern.exec(line)
        if (!match) {
            continue
        }
        const kind = match[1]
        const codec = (match[2] ?? '').toLowerCase()
        if (codec === '') {
            continue
        }
        if (kind === 'Video') {
            if (videoCodec === '') {
                videoCodec = codec
                const resolution = resolutionPattern.exec(line)
                if (resolution?.[1] && resolution[2]) {
                    width = Number(resolution[1])
                    height = Number(resolution[2])
                }
            }
        } else if (kind === 'Audio' && audioCodec === null) {
            audioCodec = codec
        }
    }
    if (videoCodec === '') {
        throw new Error('未能解析到视频流，文件可能已损坏或不是视频')
    }
    const duration = durationPattern.exec(output)
    const durationMs = duration
        ? durationToMs(duration[1] ?? '0', duration[2] ?? '0', duration[3] ?? '0')
        : 0
    return {
        container,
        videoCodec,
        audioCodec,
        width,
        height,
        durationMs,
    }
}

/** 探测结果缓存（含失败负缓存）：键为路径+大小+mtime，坏文件不会每次请求都重新 spawn。 */
const probeCache = new Map<
    string,
    { readonly probe?: VideoProbe; readonly error?: Error; readonly expiresAt: number }
>()
const probeCacheSuccessTtlMs = 5 * 60_000
const probeCacheFailureTtlMs = 30_000
const probeCacheLimit = 256

/**
 * 生成探测缓存键。
 *
 * @param path 视频文件路径
 * @returns 文件状态变化即失效的缓存键
 */
async function probeCacheKey(path: string): Promise<string> {
    try {
        const info = await stat(path)
        return `${path}:${String(info.size)}:${String(info.mtimeMs)}`
    } catch {
        return path
    }
}

/** ffmpeg 探测同时运行的进程上限：并发探测多个视频时避免一次拉起大量子进程。 */
const maxConcurrentProbes = 2
/** 正在运行的 ffmpeg 探测数量。 */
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
 * 归还一个探测并发位并直接移交给下一个等待者。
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
 * 尝试立即占用一个探测并发位。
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
 * 等待一个探测并发位。
 *
 * @returns 释放函数
 */
function waitForProbeSlot(): Promise<() => void> {
    return new Promise((resolve) => {
        probeWaiters.push(() => resolve(createProbeSlotRelease()))
    })
}

/** 探测参数：不指定输出目标，ffmpeg 打印输入信息后以非 0 退出，信息全在 stderr。 */
function ffmpegProbeArgs(path: string): string[] {
    return ['-hide_banner', '-nostdin', '-i', path]
}

/**
 * 调用 ffmpeg 解析视频容器与编码。
 *
 * @param path 视频文件路径
 * @param ffmpegPath ffmpeg 可执行文件路径；缺省时自动解析
 * @param options 输出上限与子进程注入
 * @returns 探测结果
 * @throws {Error} ffmpeg 不存在、超时、输出超限或输出中没有视频流时抛出
 */
export async function probeVideoFile(
    path: string,
    ffmpegPath?: string,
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
    const binary = ffmpegPath ?? resolveFfmpegPath()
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
        let output = ''
        let outputBytes = 0

        let child: ReturnType<typeof spawn>
        try {
            child = spawnImpl(binary, ffmpegProbeArgs(path), {
                windowsHide: true,
                stdio: ['ignore', 'ignore', 'pipe'],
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
                const parsed = parseFfmpegProbeOutput(output)
                remember(parsed)
                resolve(parsed)
            } catch (caught) {
                const failure = caught instanceof Error ? caught : new Error(String(caught))
                remember(undefined, failure)
                reject(failure)
            }
        }

        child.stderr?.on('data', (chunk: Buffer) => {
            if (settled) {
                return
            }
            outputBytes += chunk.byteLength
            if (outputBytes > outputLimitBytes) {
                child.kill('SIGKILL')
                finish(new Error(`ffmpeg 输出超过 ${String(outputLimitBytes)} 字节上限`))
                return
            }
            output = `${output}${chunk.toString()}`
        })
        child.on('error', (error: Error) => {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
                finish(new Error('未找到 ffmpeg，无法解析视频'))
                return
            }
            finish(error)
        })
        child.on('close', () => {
            // ffmpeg 只打印输入信息、不给输出文件时退出码恒为非 0，结果以解析是否成功为准。
            finish()
        })
    })
}
