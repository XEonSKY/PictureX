export {
    ALBUM_DATA_DIR_NAME,
    albumDataDirOf,
    createAlbumData,
    createAlbumPackage,
    isAlbumDataDir,
    listAlbumDirectories,
    openAlbumData,
    openAlbumPackage,
    reconnectAlbum,
    renameAlbumData,
    renameAlbumPackage,
} from './manifest'
export type { AlbumPackage, CreateAlbumOptions } from './manifest'
export {
    getAlbumMeta,
    putAlbumMeta,
    readAlbumState,
    readAlbumSyncState,
    readSequenceState,
    writeAlbumSnapshotMeta,
    writeAlbumSyncMeta,
    writeSequenceState,
} from './sync-state'
export type { AlbumState, SequenceState, SyncIncludedSegment } from './sync-state'
export {
    removeLegacyVectorDir,
    LEGACY_VECTOR_DIR,
    legacyIndexDatabasePath,
    legacyMetadataDir,
    legacyVectorDir,
    migrateAlbumPackage,
    needsLegacyMigration,
} from './migrate'
export type { AlbumMigrationResult, MigrateAlbumPackageOptions } from './migrate'
export {
    albumIndexDatabaseExists,
    albumIndexDatabasePath,
    albumVectorsDatabasePath,
    albumDataDirOfId,
    albumDatabaseConnectionCount,
    closeAlbumDatabase,
    closeAllAlbumDatabases,
    importAlbumDatabase,
    openAlbumDatabase,
    openAlbumVectorsDatabase,
    syncAlbumAsset,
    syncAlbumAssets,
    syncAlbumMeta,
    syncAlbumTags,
} from './album-db'
export {
    probeAlbumCapabilities,
    readAlbumStatus,
    refreshAlbumState,
    resolveAlbumStatus,
    saveAlbumCapabilities,
    saveAlbumStatus,
} from './status'
export type { AlbumCapabilities, AlbumStatus, ProbeOptions } from './status'
