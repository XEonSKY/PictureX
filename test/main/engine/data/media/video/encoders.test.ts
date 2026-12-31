import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
    buildTranscodeArgs,
    clearEncoderCache,
    detectAvailableEncoders,
    isHardwareFallbackTrigger,
    parseEncoderListing,
    selectVideoEncoder,
    softwareEncoder,
    transcodeFingerprint,
    transcodeVideoArgs,
} from '../../../../../../src/main/data/media/video/index.ts'

/** 一段固定的 `ffmpeg -hide_banner -encoders` 输出，覆盖硬件与软件编码器。 */
const encoderListing = [
    'Encoders:',
    ' V..... = Video',
    ' A..... = Audio',
    ' S..... = Subtitle',
    ' ...... = Multithreading capability',
    ' ------',
    ' V....D libx264              H.264 / AVC / MPEG-4 AVC / MPEG-4 part 10 (codec h264)',
    ' V....D h264_mf              H264 via MediaFoundation (codec h264)',
    ' V....D libopenh264          OpenH264 H.264 / AVC / MPEG-4 AVC / MPEG-4 part 10 (codec h264)',
    ' V....D libx265              H.265 / HEVC (codec hevc)',
    ' V....D h264_nvenc           NVIDIA NVENC H.264 encoder (codec h264)',
    ' V....D hevc_nvenc           NVIDIA NVENC hevc encoder (codec hevc)',
    ' V....D h264_qsv             H.264 (Intel Quick Sync Video) (codec h264)',
    ' V....D hevc_qsv             HEVC (Intel Quick Sync Video) (codec hevc)',
    ' V....D h264_amf             AMD AMF H.264 Encoder (codec h264)',
    ' V....D hevc_amf             AMD AMF HEVC encoder (codec hevc)',
    ' V..... mpeg4                MPEG-4 part 2 (codec mpeg4)',
    '',
].join('\n')

describe('编码器选择', () => {
    it('nvenc 可用时优先选 nvenc', () => {
        const choice = selectVideoEncoder(new Set(['h264_nvenc', 'h264_qsv', 'h264_amf']))
        expect(choice.name).toBe('h264_nvenc')
        expect(choice.vendor).toBe('nvidia')
        expect(choice.hardware).toBe(true)
        expect(choice.args).toContain('h264_nvenc')
        expect(choice.args).toContain('-cq')
    })

    it('没有 nvenc 时 qsv 优先于 amf', () => {
        const choice = selectVideoEncoder(new Set(['h264_amf', 'h264_qsv']))
        expect(choice.name).toBe('h264_qsv')
        expect(choice.vendor).toBe('intel')
        expect(choice.args).toContain('nv12')
    })

    it('只有 amf 时选 amf', () => {
        const choice = selectVideoEncoder(new Set(['h264_amf', 'libx264']))
        expect(choice.name).toBe('h264_amf')
        expect(choice.vendor).toBe('amd')
        expect(choice.args).toEqual([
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
        ])
    })

    it('没有硬件时按 h264_mf → libopenh264 → libx264 选择软件编码', () => {
        expect(selectVideoEncoder(new Set(['h264_mf', 'libopenh264', 'libx264'])).name).toBe(
            'h264_mf',
        )
        expect(selectVideoEncoder(new Set(['libopenh264', 'libx264'])).name).toBe('libopenh264')
        expect(selectVideoEncoder(new Set(['libx264'])).name).toBe('libx264')
    })

    it('没有任何已知软件编码器时回退到内置软件编码', () => {
        const choice = selectVideoEncoder(new Set(['libx265']))
        expect(choice).toBe(softwareEncoder)
        expect(choice.name).toBe('libopenh264')
        expect(choice.hardware).toBe(false)
        expect(choice.vendor).toBe('software')
        expect(choice.args).toEqual(transcodeVideoArgs)
    })

    it('偏好可用时优先于默认优先级', () => {
        const choice = selectVideoEncoder(new Set(['h264_nvenc', 'h264_amf']), 'h264_amf')
        expect(choice.name).toBe('h264_amf')
        expect(choice.vendor).toBe('amd')
    })

    it('偏好不可用时被忽略，按默认优先级选', () => {
        const choice = selectVideoEncoder(new Set(['h264_nvenc']), 'h264_amf')
        expect(choice.name).toBe('h264_nvenc')
    })

    it('偏好支持厂商别名与软件别名', () => {
        const available = new Set(['h264_nvenc', 'h264_qsv', 'libopenh264'])
        expect(selectVideoEncoder(available, 'intel').name).toBe('h264_qsv')
        expect(selectVideoEncoder(available, 'nvidia').name).toBe('h264_nvenc')
        expect(selectVideoEncoder(available, 'software').name).toBe('libopenh264')
        expect(selectVideoEncoder(new Set(['h264_nvenc', 'libx264']), 'x264').name).toBe('libx264')
        expect(selectVideoEncoder(available, 'unknown').name).toBe('h264_nvenc')
    })
})

describe('编码器检测', () => {
    beforeEach(() => {
        clearEncoderCache()
    })

    it('解析 ffmpeg -encoders 输出', () => {
        const names = parseEncoderListing(encoderListing)
        expect(names.has('h264_nvenc')).toBe(true)
        expect(names.has('hevc_nvenc')).toBe(true)
        expect(names.has('h264_qsv')).toBe(true)
        expect(names.has('hevc_qsv')).toBe(true)
        expect(names.has('h264_amf')).toBe(true)
        expect(names.has('hevc_amf')).toBe(true)
        expect(names.has('libx264')).toBe(true)
        expect(names.has('libopenh264')).toBe(true)
        expect(names.has('h264_mf')).toBe(true)
        expect(names.has('libx265')).toBe(true)
        // 表头与说明行不能被当成编码器名。
        expect(names.has('Video')).toBe(false)
        expect(names.has('=')).toBe(false)
    })

    it('检测结果按 ffmpeg 路径缓存，一次进程内只执行一次', async () => {
        const runner = vi.fn(async () => encoderListing)
        const first = await detectAvailableEncoders('E:/fake/ffmpeg-a.exe', runner)
        const second = await detectAvailableEncoders('E:/fake/ffmpeg-a.exe', runner)
        expect(runner).toHaveBeenCalledTimes(1)
        expect(first).toBe(second)
        expect(first.has('h264_nvenc')).toBe(true)
        // 换路径要重新检测。
        await detectAvailableEncoders('E:/fake/ffmpeg-b.exe', runner)
        expect(runner).toHaveBeenCalledTimes(2)
    })

    it('检测失败时返回空集合，选择结果回退软件编码', async () => {
        const runner = vi.fn(async () => {
            throw new Error('未找到 ffmpeg')
        })
        const available = await detectAvailableEncoders('E:/fake/missing.exe', runner)
        expect(available.size).toBe(0)
        expect(selectVideoEncoder(available)).toBe(softwareEncoder)
    })
})

describe('转码指纹与硬件回退判据', () => {
    it('指纹随编码器参数与编码器名变化', () => {
        const nvenc = selectVideoEncoder(new Set(['h264_nvenc']))
        const qsv = selectVideoEncoder(new Set(['h264_qsv']))
        const nvencFingerprint = transcodeFingerprint(nvenc.args, nvenc.name)
        const qsvFingerprint = transcodeFingerprint(qsv.args, qsv.name)
        const softwareFingerprint = transcodeFingerprint(softwareEncoder.args, softwareEncoder.name)
        expect(nvencFingerprint).toHaveLength(16)
        expect(nvencFingerprint).not.toBe(qsvFingerprint)
        expect(nvencFingerprint).not.toBe(softwareFingerprint)
        // 编码器名参与哈希：同名参数换编码器也不会复用旧缓存。
        const sameArgs = ['-c:v', 'h264_nvenc']
        expect(transcodeFingerprint(sameArgs, 'h264_nvenc')).not.toBe(
            transcodeFingerprint(sameArgs, 'h264_qsv'),
        )
        expect(transcodeFingerprint(sameArgs, 'h264_nvenc')).toBe(
            transcodeFingerprint(sameArgs, 'h264_nvenc'),
        )
    })

    it('仅硬件编码失败的典型输出触发回退', () => {
        expect(isHardwareFallbackTrigger('No such filter: nvenc')).toBe(true)
        expect(isHardwareFallbackTrigger('Cannot load nvcuda.dll')).toBe(true)
        expect(isHardwareFallbackTrigger('OpenEncodeSessionEx failed: out of memory')).toBe(true)
        expect(isHardwareFallbackTrigger('Function not implemented')).toBe(true)
        expect(isHardwareFallbackTrigger('Invalid data found when processing input')).toBe(false)
        expect(isHardwareFallbackTrigger('')).toBe(false)
    })

    it('buildTranscodeArgs 使用传入的编码器参数', () => {
        const args = buildTranscodeArgs({
            sourcePath: 'in.mkv',
            targetPath: 'out.mp4',
            hasAudio: false,
            reportProgress: true,
            videoArgs: softwareEncoder.args,
        })
        expect(args).toContain(softwareEncoder.name)
        expect(args).not.toContain('libx264')
        expect(args).toContain('-an')
    })
})
