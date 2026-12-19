import { ref } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { VideoPlayback } from '../../../../src/renderer/contracts'
import { useVideoSession } from '../../../../src/renderer/util/video/use-video-session.ts'

/**
 * 构造播放准备结果。
 *
 * @param patch 覆盖字段
 * @returns 播放准备结果
 */
function playback(patch: Partial<VideoPlayback> = {}): VideoPlayback {
    return {
        playable: false,
        mode: 'transcoded',
        url: '',
        width: 1920,
        height: 1080,
        durationMs: 30_000,
        codec: 'hevc',
        audioCodec: 'aac',
        prepared: false,
        progress: 0.25,
        etaMs: 6000,
        queuePosition: 0,
        ...patch,
    }
}

afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
})

describe('useVideoSession 转码状态', () => {
    it('透传 ETA、排队位置与进度，并在就绪后切换来源', async () => {
        vi.useFakeTimers()
        let calls = 0
        const session = useVideoSession({
            albumId: ref('aaaaaaaaaaaa'),
            seq: ref(1),
            directUrl: ref(null),
            originalUrl: ref(null),
            durationMs: ref(0),
            frameReady: ref(false),
            fetchPlayback: async () => {
                calls += 1
                return calls === 1
                    ? playback({ etaMs: 6000, queuePosition: 2, progress: 0.25 })
                    : playback({
                          prepared: true,
                          playable: true,
                          url: '/cache/a.mp4',
                          progress: 1,
                          etaMs: null,
                      })
            },
        })
        const preparing = session.prepare()
        await Promise.resolve()
        await Promise.resolve()
        expect(session.status.value).toBe('preparing')
        expect(session.playback.value).toMatchObject({ etaMs: 6000, queuePosition: 2 })
        expect(session.progress.value).toBe(0.25)
        await vi.advanceTimersByTimeAsync(700)
        await preparing
        expect(session.status.value).toBe('ready')
        expect(session.sourceUrl.value).toBe('/cache/a.mp4')
        session.dispose()
    })

    it('用户取消时请求引擎取消并停止轮询', async () => {
        vi.useFakeTimers()
        const cancelPlayback = vi.fn(async () => ({ cancelled: true }))
        let calls = 0
        const session = useVideoSession({
            albumId: ref('aaaaaaaaaaaa'),
            seq: ref(1),
            directUrl: ref(null),
            originalUrl: ref(null),
            durationMs: ref(0),
            frameReady: ref(false),
            fetchPlayback: async () => {
                calls += 1
                return playback()
            },
            cancelPlayback,
        })
        const preparing = session.prepare()
        await Promise.resolve()
        await Promise.resolve()
        expect(session.status.value).toBe('preparing')
        await session.cancel()
        expect(cancelPlayback).toHaveBeenCalledWith('aaaaaaaaaaaa', 1)
        expect(session.status.value).toBe('cancelled')
        await vi.advanceTimersByTimeAsync(1400)
        await preparing
        expect(calls).toBe(1)
        session.dispose()
    })

    it('切换资产时取消上一条视频尚未完成的转码准备', async () => {
        vi.useFakeTimers()
        const cancelPlayback = vi.fn(async () => ({ cancelled: true }))
        const albumId = ref('aaaaaaaaaaaa')
        const seq = ref(1)
        const session = useVideoSession({
            albumId,
            seq,
            directUrl: ref(null),
            originalUrl: ref(null),
            durationMs: ref(0),
            frameReady: ref(false),
            fetchPlayback: async (_id, currentSeq) =>
                playback(
                    currentSeq === 2
                        ? { prepared: true, playable: true, url: '/v2.mp4' }
                        : playback(),
                ),
            cancelPlayback,
        })
        const first = session.prepare()
        await Promise.resolve()
        await Promise.resolve()
        seq.value = 2
        const second = session.prepare()
        expect(cancelPlayback).toHaveBeenCalledWith('aaaaaaaaaaaa', 1)
        await Promise.resolve()
        await Promise.resolve()
        await vi.advanceTimersByTimeAsync(700)
        await Promise.all([first, second])
        expect(session.status.value).toBe('ready')
        expect(session.sourceUrl.value).toBe('/v2.mp4')
        session.dispose()
    })
})
