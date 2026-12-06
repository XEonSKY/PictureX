/** PictureX 业务内核入口。 */
export { createEngine } from './engine'
export type { Engine, EngineEvent, EngineLogger, EngineOptions } from './engine'
export {
    createEngineServer,
    createFetchHandler,
    createIpcTransport,
    createNodeHandler,
} from './server'
export type {
    EngineRequestHandler,
    EngineServer,
    EngineTransport,
    FetchHandler,
    FetchHandlerOptions,
    IpcPortLike,
} from './server'
export {
    createAlbumPackage,
    listAlbumDirectories,
    openAlbumPackage,
    reconnectAlbum,
} from '@picturex/core/album'
export type { AlbumPackage, CreateAlbumOptions } from '@picturex/core/album'
export {
    allocateSequence,
    createAssetId,
    formatSeq,
    generateAlbumId,
    generateMachineId,
    getOrCreateMachineId,
    isAlbumId,
    isAssetId,
    isMachineId,
    parseAssetId,
    readSequenceState,
} from '@picturex/core/id'
export type { AllocateOptions, SequenceRange, SequenceState } from '@picturex/core/id'
export {
    attachTag,
    createOrGetTag,
    detachTag,
    listTags,
    mergeTags,
    normalizeTagKey,
    setTagDisplayName,
} from '@picturex/core/tags'
export type { CreateTagInput, TagOrigin, TagRow } from '@picturex/core/tags'
// 同步内核（快照 / 日志段 / HLC 合并 / 压缩）为实验性实现，未接入生产链路，不进入包公共入口。
export {
    defaultSettings,
    invalidateSettingsCache,
    loadSettings,
    saveSettings,
} from '@picturex/core/settings'
export { resolveDataDir } from '@picturex/core/utils/data-dir'
export type { ResolveDataDirOptions, RuntimeMode } from '@picturex/core/utils/data-dir'
export { createTaskCenter, TaskCenter } from '@picturex/core/jobs'
export type {
    CreateTaskInput,
    ListTasksFilter,
    TaskCenterOptions,
    TaskEvent,
} from '@picturex/core/jobs'
export { createComputePool, ComputePool } from '@picturex/core/jobs/compute-pool'
export type {
    ComputePoolOptions,
    ComputeTask,
    InlineCompute,
} from '@picturex/core/jobs/compute-pool'
export {
    acquireAlbumLock,
    cleanupStaleLocks,
    listAlbumLocks,
    readAlbumLock,
    releaseAlbumLock,
    withAlbumLock,
} from '@picturex/core/locks'
export type { AcquireLockInput, AlbumLock, CleanupLocksOptions } from '@picturex/core/locks'
export {
    probeAlbumCapabilities,
    readAlbumStatus,
    refreshAlbumState,
    resolveAlbumStatus,
    saveAlbumCapabilities,
    saveAlbumStatus,
} from '@picturex/core/album'
export type { AlbumCapabilities, AlbumStatus, ProbeOptions } from '@picturex/core/album'
export {
    collectMediaFiles,
    detectMedia,
    hashFile,
    hashFiles,
    probeImageSize,
    runImport,
    scanMediaFiles,
    writeAsset,
} from '@picturex/core/import'
export type {
    ImageSize,
    ImportDependencies,
    ImportItemResult,
    ImportRunOptions,
    ImportSummary,
    MediaFile,
    MediaKind,
    ScanOptions,
    WriteAssetOptions,
    WrittenAsset,
} from '@picturex/core/import'
export {
    analyzeAssetFile,
    appendThumb,
    appendThumbs,
    crc32,
    getThumb,
    listThumbEntries,
    markThumbState,
    putThumb,
    readJpegThumbnail,
    readPreviewFrame,
    readThumb,
    rewriteThumbPack,
    saveLqip,
    signMediaUrl,
    thumbPackPath,
    verifyMediaUrl,
} from '@picturex/core/media'
export type {
    AnalyzeAssetInput,
    AnalyzeAssetResult,
    LqipRecord,
    MediaUrlKind,
    PutThumbOptions,
    SignMediaUrlInput,
    ThumbEntry,
    ThumbRow,
    ThumbSize,
    ThumbState,
    VerifiedMediaUrl,
} from '@picturex/core/media'
export {
    createTaggerChain,
    downloadModel,
    ExternalTagger,
    hashModelFile,
    listInstalledModels,
    mergePredictions,
    parseModelManifest,
    removeModelFiles,
    StaticTagger,
    verifyModelFile,
} from './ai'
export type {
    DownloadModelOptions,
    DownloadModelResult,
    ExternalTaggerOptions,
    ModelEntry,
    ModelFile,
    ModelManifest,
    TagInput,
    TagPrediction,
    Tagger,
} from './ai'
// 网络错误诊断供主进程与引擎共用同一份实现。
export { describeFetchError, isNetworkFetchError } from '@picturex/core/net/errors'
