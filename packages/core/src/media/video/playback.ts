import type { VideoProbe } from './probe'

/** 播放方式：原文件直出或转码后播放。 */
export type PlaybackMode = 'direct' | 'transcoded'

/** mp4 系列容器别名。 */
const mp4Aliases: readonly string[] = ['mov', 'mp4', 'm4a', 'm4v', '3gp', '3g2', 'mj2', 'ismv']

/** mp4/mov 容器里 Chromium 能直接解码的视频编码。 */
const mp4VideoCodecs: readonly string[] = ['h264', 'av1']

/** mp4/mov 容器里 Chromium 能直接解码的音频编码。 */
const mp4AudioCodecs: readonly string[] = ['aac', 'mp3']

/** webm/matroska 容器里 Chromium 能直接解码的视频编码。 */
const webmVideoCodecs: readonly string[] = ['vp8', 'vp9', 'av1']

/** webm/matroska 容器里 Chromium 能直接解码的音频编码。 */
const webmAudioCodecs: readonly string[] = ['opus', 'vorbis']

/**
 * 判断容器属于哪一组。
 *
 * @param container ffmpeg 报告的容器别名串
 * @returns `mp4`、`webm` 或 null（其余容器一律转码）
 */
export function containerFamily(container: string): 'mp4' | 'webm' | null {
    const aliases = container
        .toLowerCase()
        .split(',')
        .map((alias) => alias.trim())
        .filter((alias) => alias.length > 0)
    if (aliases.includes('webm')) {
        return 'webm'
    }
    return aliases.some((alias) => mp4Aliases.includes(alias)) ? 'mp4' : null
}

/**
 * 判断视频能否被 Chromium 直接播放。
 *
 * 白名单按容器分组：mp4 系列只接受 h264/av1 + aac/mp3，
 * webm 只接受 vp8/vp9/av1 + opus/vorbis。其余编码（hevc、mpeg4、prores、wmv 等）
 * 一律转码，避免出现「能加载但只有声音没有画面」的黑屏。
 *
 * @param probe 视频探测结果
 * @returns 能否直接播放
 */
export function isChromiumPlayable(probe: VideoProbe): boolean {
    const videoCodec = probe.videoCodec.toLowerCase()
    const audioCodec = probe.audioCodec?.toLowerCase() ?? null
    const family = containerFamily(probe.container)
    if (family === 'mp4') {
        if (!mp4VideoCodecs.includes(videoCodec)) {
            return false
        }
        return audioCodec === null || mp4AudioCodecs.includes(audioCodec)
    }
    if (family === 'webm') {
        if (!webmVideoCodecs.includes(videoCodec)) {
            return false
        }
        return audioCodec === null || webmAudioCodecs.includes(audioCodec)
    }
    return false
}

/**
 * 决定播放方式。
 *
 * @param probe 视频探测结果
 * @returns `direct` 表示直接播放原文件，`transcoded` 表示需要转码
 */
export function resolvePlaybackMode(probe: VideoProbe): PlaybackMode {
    return isChromiumPlayable(probe) ? 'direct' : 'transcoded'
}
