/** PictureX 业务内核入口。 */
export { createEngine } from './engine'
export type { Engine, EngineEvent, EngineLogger, EngineOptions } from './engine'
export { createEngineServer, createIpcTransport } from './server'
export type { EngineRequestHandler, EngineServer, EngineTransport, IpcPortLike } from './server'
export {
    createAlbumPackage,
    listAlbumDirectories,
    openAlbumPackage,
    reconnectAlbum,
} from './data/album'
export type { AlbumPackage, CreateAlbumOptions } from './data/album'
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
} from './data/id'
export type { AllocateOptions, SequenceRange, SequenceState } from './data/id'
export {
    attachTag,
    createOrGetTag,
    detachTag,
    listTags,
    mergeTags,
    normalizeTagKey,
    setTagDisplayName,
} from './data/tags'
export type { CreateTagInput, TagOrigin, TagRow } from './data/tags'
// 同步内核（快照 / 日志段 / HLC 合并 / 压缩）为实验性实现，未接入生产链路，不进入包公共入口。
export {
    defaultSettings,
    invalidateSettingsCache,
    loadSettings,
    saveSettings,
} from './data/settings'
export { resolveDataDir } from './data/util/data-dir'
export type { ResolveDataDirOptions, RuntimeMode } from './data/util/data-dir'
export { createTaskCenter, TaskCenter } from './data/jobs'
export type { CreateTaskInput, ListTasksFilter, TaskCenterOptions, TaskEvent } from './data/jobs'
export { createComputePool, ComputePool } from './data/jobs/compute-pool'
export type { ComputePoolOptions, ComputeTask, InlineCompute } from './data/jobs/compute-pool'
export {
    acquireAlbumLock,
    cleanupStaleLocks,
    listAlbumLocks,
    readAlbumLock,
    releaseAlbumLock,
} from './data/locks'
export type { AcquireLockInput, AlbumLock, CleanupLocksOptions } from './data/locks'
export {
    probeAlbumCapabilities,
    readAlbumStatus,
    refreshAlbumState,
    resolveAlbumStatus,
    saveAlbumCapabilities,
    saveAlbumStatus,
} from './data/album'
export type { AlbumCapabilities, AlbumStatus, ProbeOptions } from './data/album'
export {
    collectMediaFiles,
    detectMedia,
    hashFile,
    hashFiles,
    probeImageSize,
    runImport,
    scanMediaFiles,
    writeAsset,
} from './data/import'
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
} from './data/import'
export {
    analyzeAssetFile,
    appendThumb,
    appendThumbs,
    crc32,
    getThumb,
    listThumbEntries,
    markThumbState,
    putThumb,
    putThumbBatch,
    readThumb,
    rewriteThumbPack,
    thumbPackPath,
} from './data/media'
export type {
    AnalyzeAssetInput,
    AnalyzeAssetResult,
    PutThumbBatchItem,
    PutThumbBatchOptions,
    PutThumbOptions,
    ThumbEntry,
    ThumbRow,
    ThumbSize,
    ThumbState,
} from './data/media'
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
export { describeFetchError, isNetworkFetchError } from './data/net/errors'
