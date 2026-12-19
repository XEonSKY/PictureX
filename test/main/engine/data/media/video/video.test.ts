import { describe, expect, it } from 'vitest'
import { join } from 'node:path'
import {
    buildTranscodeArgs,
    describeTranscodeFailure,
    isChromiumPlayable,
    parseFfprobeOutput,
    parseFfprobeSeconds,
    parseFfmpegClock,
    parseFfmpegProgressChunk,
    parseFfmpegProgressLine,
    progressRatio,
    resolvePlaybackMode,
    containerFamily,
    transcodeCacheFileName,
    transcodeCachePath,
    transcodeFingerprint,
} from '../../../../../../src/main/engine/data/media/video/index.ts'

/** 典型 mp4+h264+aac 的 ffprobe JSON 输出。 */
const h264Mp4Output = JSON.stringify({
    streams: [
        { codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080 },
        { codec_type: 'audio', codec_name: 'aac' },
    ],
    format: { format_name: 'mov,mp4,m4a,3gp,3g2,mj2', duration: '62.500000' },
})

describe('ffprobe 输出解析', () => {
    it('解析容器、编码、分辨率与时长', () => {
        expect(parseFfprobeOutput(h264Mp4Output)).toEqual({
            container: 'mov,mp4,m4a,3gp,3g2,mj2',
            videoCodec: 'h264',
            audioCodec: 'aac',
            width: 1920,
            height: 1080,
            durationMs: 62_500,
        })
    })

    it('无音轨时 audioCodec 为 null', () => {
        const silent = JSON.stringify({
            streams: [{ codec_type: 'video', codec_name: 'hevc', width: 1280, height: 720 }],
            format: { format_name: 'matroska,webm', duration: '3.000000' },
        })
        const probe = parseFfprobeOutput(silent)
        expect(probe.container).toBe('matroska,webm')
        expect(probe.videoCodec).toBe('hevc')
        expect(probe.audioCodec).toBeNull()
        expect(probe.width).toBe(1280)
        expect(probe.height).toBe(720)
        expect(probe.durationMs).toBe(3000)
    })

    it('没有视频流时报错而不是静默返回', () => {
        const audioOnly = JSON.stringify({
            streams: [{ codec_type: 'audio', codec_name: 'mp3' }],
            format: { format_name: 'mp3', duration: '1.0' },
        })
        expect(() => parseFfprobeOutput(audioOnly)).toThrow(/视频流/)
    })

    it('非法 JSON 报错', () => {
        expect(() => parseFfprobeOutput('not json')).toThrow(/JSON/)
    })

    it('秒数文本按毫秒换算', () => {
        expect(parseFfprobeSeconds('1.50')).toBe(1500)
        expect(parseFfprobeSeconds('0')).toBe(0)
        expect(parseFfprobeSeconds('N/A')).toBe(0)
    })
})

describe('Chromium 可播放白名单', () => {
    /**
     * 构造探测结果。
     *
     * @param container 容器
     * @param videoCodec 视频编码
     * @param audioCodec 音频编码
     * @returns 探测结果
     */
    function probe(
        container: string,
        videoCodec: string,
        audioCodec: string | null,
    ): ReturnType<typeof parseFfprobeOutput> {
        return { container, videoCodec, audioCodec, width: 1920, height: 1080, durationMs: 1000 }
    }

    it('mp4 的 h264 + aac 直接播放', () => {
        expect(isChromiumPlayable(probe('mov', 'h264', 'aac'))).toBe(true)
        expect(resolvePlaybackMode(probe('mov', 'h264', 'aac'))).toBe('direct')
    })

    it('webm 的 vp9 + opus 直接播放', () => {
        expect(isChromiumPlayable(probe('matroska,webm', 'vp9', 'opus'))).toBe(true)
        expect(isChromiumPlayable(probe('matroska,webm', 'vp8', null))).toBe(true)
    })

    it('hevc / mpeg4 / prores 需要转码', () => {
        expect(resolvePlaybackMode(probe('mov', 'hevc', 'aac'))).toBe('transcoded')
        expect(resolvePlaybackMode(probe('mov', 'mpeg4', 'aac'))).toBe('transcoded')
        expect(resolvePlaybackMode(probe('mov', 'prores', 'pcm_s16le'))).toBe('transcoded')
    })

    it('容器与编码不匹配时转码', () => {
        // avi 容器即使编码是 h264 也不在 Chromium 支持范围内。
        expect(resolvePlaybackMode(probe('avi', 'h264', 'mp3'))).toBe('transcoded')
        expect(containerFamily('avi')).toBeNull()
        expect(containerFamily('mov,mp4,m4a,3gp,3g2,mj2')).toBe('mp4')
        expect(containerFamily('matroska,webm')).toBe('webm')
        expect(resolvePlaybackMode(probe('matroska,webm', 'h264', 'aac'))).toBe('transcoded')
        // mp4 里的 vp9 不在白名单内，转码更稳。
        expect(resolvePlaybackMode(probe('mov', 'vp9', 'opus'))).toBe('transcoded')
        // 未知音频编码同样转码。
        expect(resolvePlaybackMode(probe('mov', 'h264', 'pcm_s16le'))).toBe('transcoded')
    })
})

describe('转码参数与缓存键', () => {
    it('参数指纹随参数变化且稳定', () => {
        const base = ['-c:v', 'libx264', '-crf', '20']
        expect(transcodeFingerprint(base)).toBe(transcodeFingerprint([...base]))
        expect(transcodeFingerprint(base)).toHaveLength(16)
        expect(transcodeFingerprint(base)).not.toBe(transcodeFingerprint(['-c:v', 'libx264']))
    })

    it('缓存文件名与路径符合约定', () => {
        expect(transcodeCacheFileName('abc123', 'deadbeef')).toBe('abc123-deadbeef.mp4')
        expect(transcodeCachePath('/data/cache', 'abc123', 'deadbeef')).toBe(
            join('/data/cache', 'video-transcode', 'abc123-deadbeef.mp4'),
        )
    })

    it('有音轨时编码 aac，无音轨时 -an', () => {
        const withAudio = buildTranscodeArgs({
            sourcePath: 'in.mkv',
            targetPath: 'out.mp4',
            hasAudio: true,
            reportProgress: true,
        })
        expect(withAudio).toContain('libx264')
        expect(withAudio).toContain('veryfast')
        expect(withAudio).toContain('+faststart')
        expect(withAudio).toContain('aac')
        expect(withAudio).not.toContain('-an')
        expect(withAudio.at(-1)).toBe('out.mp4')

        const silent = buildTranscodeArgs({
            sourcePath: 'in.mkv',
            targetPath: 'out.mp4',
            hasAudio: false,
            reportProgress: false,
        })
        expect(silent).toContain('-an')
        expect(silent).not.toContain('aac')
        expect(silent).not.toContain('pipe:1')
    })
})

describe('转码进度解析', () => {
    it('解析 out_time_us 与 out_time_ms（两者均为微秒）', () => {
        expect(parseFfmpegProgressLine('out_time_us=1500000')).toBe(1500)
        expect(parseFfmpegProgressLine('out_time_ms=2500000')).toBe(2500)
        expect(parseFfmpegProgressLine('out_time=00:00:02.50')).toBe(2500)
        expect(parseFfmpegProgressLine('progress=continue')).toBeNull()
        expect(parseFfmpegProgressLine('frame=42')).toBeNull()
    })

    it('按块取最后一个有效进度', () => {
        const chunk = 'frame=1\nout_time_us=500000\nprogress=continue\nout_time_us=900000\n'
        expect(parseFfmpegProgressChunk(chunk)).toBe(900)
        expect(parseFfmpegProgressChunk('frame=1\n')).toBeNull()
    })

    it('时间时钟与进度比例', () => {
        expect(parseFfmpegClock('00:00:01.00')).toBe(1000)
        expect(parseFfmpegClock('bad')).toBeNull()
        expect(progressRatio(500, 1000)).toBe(0.5)
        expect(progressRatio(2000, 1000)).toBe(1)
        expect(progressRatio(-5, 1000)).toBe(0)
        expect(progressRatio(500, 0)).toBe(0)
    })
})

describe('转码失败原因', () => {
    it('磁盘不足与解码失败给出明确原因', () => {
        expect(describeTranscodeFailure('No space left on device', 1)).toBe(
            '磁盘空间不足，无法缓存转码结果',
        )
        expect(describeTranscodeFailure('Invalid data found when processing input', 1)).toContain(
            '视频解码失败',
        )
        expect(describeTranscodeFailure('', 2)).toContain('退出码 2')
    })
})
