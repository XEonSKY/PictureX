/**
 * 视频播放准备：编码探测、可播放判断、转码参数、进度解析、编码器选择与转码队列。
 */
export {
    parseFfprobeOutput,
    parseFfprobeSeconds,
    probeVideoFile,
    resolveFfprobePath,
} from './probe'
export type { VideoProbe } from './probe'
export { containerFamily, isChromiumPlayable, resolvePlaybackMode } from './playback'
export {
    clearEncoderCache,
    detectAvailableEncoders,
    hardwareVideoArgSets,
    parseEncoderListing,
    selectVideoEncoder,
    softwareEncoder,
} from './encoders'
export type { VideoEncoderChoice } from './encoders'
export {
    buildTranscodeArgs,
    transcodeAudioArgs,
    transcodeCacheFileName,
    transcodeCachePath,
    transcodeContainerArgs,
    transcodeFingerprint,
    transcodeVideoArgs,
} from './fingerprint'
export {
    parseFfmpegClock,
    parseFfmpegProgressChunk,
    parseFfmpegProgressLine,
    progressRatio,
} from './progress'
export {
    describeTranscodeFailure,
    isHardwareFallbackTrigger,
    VideoTranscodeQueue,
} from './transcode'
export type {
    VideoTranscodePriority,
    VideoTranscodeRequest,
    VideoTranscodeState,
} from './transcode'
export {
    getVideoSprite,
    spriteColumns,
    spriteFrameCount,
    spriteTileWidth,
    videoSpriteCachePath,
} from './sprite'
export type { VideoSprite, VideoSpriteRequest } from './sprite'
