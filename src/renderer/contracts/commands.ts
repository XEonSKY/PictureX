// 由 routes.ts 的 command/timeout 生成的轻量渲染层命令表；不含 zod schema，避免首屏拖入整套校验器。
/** 渲染层请求只需要命令名与超时分类。 */
export interface CommandRoute {
    readonly command: string
    readonly timeout?: 'default' | 'long'
}

/** 渲染层命令元数据。 */
export const listAlbumsRoute: CommandRoute = { command: 'listAlbums', timeout: 'long' }
/** 渲染层命令元数据。 */
export const createAlbumRoute: CommandRoute = { command: 'createAlbum', timeout: 'long' }
/** 渲染层命令元数据。 */
export const probeAlbumFolderRoute: CommandRoute = { command: 'probeAlbumFolder' }
/** 渲染层命令元数据。 */
export const listAssetsRoute: CommandRoute = { command: 'listAssets', timeout: 'long' }
/** 渲染层命令元数据。 */
export const listLibraryAssetsRoute: CommandRoute = {
    command: 'listLibraryAssets',
    timeout: 'long',
}
/** 渲染层命令元数据。 */
export const updateAlbumRoute: CommandRoute = { command: 'updateAlbum' }
/** 渲染层命令元数据。 */
export const setAlbumKindRoute: CommandRoute = { command: 'setAlbumKind', timeout: 'long' }
/** 渲染层命令元数据。 */
export const linkExternalFileRoute: CommandRoute = { command: 'linkExternalFile' }
/** 渲染层命令元数据。 */
export const verifyLinkedAlbumRoute: CommandRoute = {
    command: 'verifyLinkedAlbum',
    timeout: 'long',
}
/** 渲染层命令元数据。 */
export const rescanLinkedAlbumRoute: CommandRoute = {
    command: 'rescanLinkedAlbum',
    timeout: 'long',
}
/** 渲染层命令元数据。 */
export const deleteAlbumRoute: CommandRoute = { command: 'deleteAlbum' }
/** 渲染层命令元数据。 */
export const favoriteAssetRoute: CommandRoute = { command: 'favoriteAsset' }
/** 渲染层命令元数据。 */
export const deleteAssetRoute: CommandRoute = { command: 'deleteAsset' }
/** 渲染层命令元数据。 */
export const restoreAssetRoute: CommandRoute = { command: 'restoreAsset' }
/** 渲染层命令元数据。 */
export const getAssetTagsRoute: CommandRoute = { command: 'getAssetTags' }
/** 渲染层命令元数据。 */
export const getAssetThumbnailRoute: CommandRoute = {
    command: 'getAssetThumbnail',
    timeout: 'long',
}
/** 渲染层命令元数据。 */
export const getAssetVideoRoute: CommandRoute = { command: 'getAssetVideo' }
/** 渲染层命令元数据。 */
export const cancelAssetVideoRoute: CommandRoute = { command: 'cancelAssetVideo' }
/** 渲染层命令元数据。 */
export const getAssetSpriteRoute: CommandRoute = { command: 'getAssetSprite', timeout: 'long' }
/** 渲染层命令元数据。 */
export const getAssetInfoRoute: CommandRoute = { command: 'getAssetInfo' }
/** 渲染层命令元数据。 */
export const getAssetPixivRoute: CommandRoute = { command: 'getAssetPixiv' }
/** 渲染层命令元数据。 */
export const getAssetFrameRoute: CommandRoute = { command: 'getAssetFrame', timeout: 'long' }
/** 渲染层命令元数据。 */
export const renameAssetRoute: CommandRoute = { command: 'renameAsset' }
/** 渲染层命令元数据。 */
export const rewriteAssetRoute: CommandRoute = { command: 'rewriteAsset', timeout: 'long' }
/** 渲染层命令元数据。 */
export const copyAssetToAlbumRoute: CommandRoute = { command: 'copyAssetToAlbum', timeout: 'long' }
/** 渲染层命令元数据。 */
export const getDiagnosticsRoute: CommandRoute = { command: 'getDiagnostics' }
/** 渲染层命令元数据。 */
export const batchAssetsRoute: CommandRoute = { command: 'batchAssets', timeout: 'long' }
/** 渲染层命令元数据。 */
export const setAlbumCoverRoute: CommandRoute = { command: 'setAlbumCover' }
/** 渲染层命令元数据。 */
export const setAssetTagsRoute: CommandRoute = { command: 'setAssetTags' }
/** 渲染层命令元数据。 */
export const listDuplicateGroupsRoute: CommandRoute = { command: 'listDuplicateGroups' }
/** 渲染层命令元数据。 */
export const listSimilarGroupsRoute: CommandRoute = { command: 'listSimilarGroups' }
/** 渲染层命令元数据。 */
export const cleanupDuplicateGroupRoute: CommandRoute = { command: 'cleanupDuplicateGroup' }
/** 渲染层命令元数据。 */
export const exportAssetsRoute: CommandRoute = { command: 'exportAssets', timeout: 'long' }
/** 渲染层命令元数据。 */
export const listDirectoryRoute: CommandRoute = { command: 'listDirectory' }
/** 渲染层命令元数据。 */
export const getAlbumInfoStatsRoute: CommandRoute = { command: 'getAlbumInfoStats' }
/** 渲染层命令元数据。 */
export const systemInfoRoute: CommandRoute = { command: 'systemInfo' }
/** 渲染层命令元数据。 */
export const storageInfoRoute: CommandRoute = { command: 'storageInfo' }
/** 渲染层命令元数据。 */
export const listLogFilesRoute: CommandRoute = { command: 'listLogFiles' }
/** 渲染层命令元数据。 */
export const readLogFileRoute: CommandRoute = { command: 'readLogFile' }
/** 渲染层命令元数据。 */
export const clearLogsRoute: CommandRoute = { command: 'clearLogs' }
/** 渲染层命令元数据。 */
export const exportLogsRoute: CommandRoute = { command: 'exportLogs' }
/** 渲染层命令元数据。 */
export const listSystemMessagesRoute: CommandRoute = { command: 'listSystemMessages' }
/** 渲染层命令元数据。 */
export const markMessagesReadRoute: CommandRoute = { command: 'markMessagesRead' }
/** 渲染层命令元数据。 */
export const deleteSystemMessageRoute: CommandRoute = { command: 'deleteSystemMessage' }
/** 渲染层命令元数据。 */
export const clearCacheRoute: CommandRoute = { command: 'clearCache', timeout: 'long' }
/** 渲染层命令元数据。 */
export const listGlobalTagsRoute: CommandRoute = { command: 'listGlobalTags' }
/** 渲染层命令元数据。 */
export const createGlobalTagRoute: CommandRoute = { command: 'createGlobalTag' }
/** 渲染层命令元数据。 */
export const updateGlobalTagRoute: CommandRoute = { command: 'updateGlobalTag' }
/** 渲染层命令元数据。 */
export const deleteGlobalTagRoute: CommandRoute = { command: 'deleteGlobalTag' }
/** 渲染层命令元数据。 */
export const mergeGlobalTagRoute: CommandRoute = { command: 'mergeGlobalTag' }
/** 渲染层命令元数据。 */
export const exportTagsRoute: CommandRoute = { command: 'exportTags' }
/** 渲染层命令元数据。 */
export const importTagsRoute: CommandRoute = { command: 'importTags' }
/** 渲染层命令元数据。 */
export const listPixivWorksRoute: CommandRoute = { command: 'listPixivWorks' }
/** 渲染层命令元数据。 */
export const getPixivWorkRoute: CommandRoute = { command: 'getPixivWork' }
/** 渲染层命令元数据。 */
export const listPixivAuthorsRoute: CommandRoute = { command: 'listPixivAuthors' }
/** 渲染层命令元数据。 */
export const listPixivTagsRoute: CommandRoute = { command: 'listPixivTags' }
/** 渲染层命令元数据。 */
export const getPixivOverviewRoute: CommandRoute = { command: 'getPixivOverview' }
/** 渲染层命令元数据。 */
export const exportPixivRoute: CommandRoute = { command: 'exportPixiv', timeout: 'long' }
/** 渲染层命令元数据。 */
export const importPixivRoute: CommandRoute = { command: 'importPixiv', timeout: 'long' }
/** 渲染层命令元数据。 */
export const proxyPixivImageRoute: CommandRoute = { command: 'proxyPixivImage', timeout: 'long' }
/** 渲染层命令元数据。 */
export const getPixivIllustRoute: CommandRoute = { command: 'getPixivIllust' }
/** 渲染层命令元数据。 */
export const setPixivBookmarkRoute: CommandRoute = { command: 'setPixivBookmark' }
/** 渲染层命令元数据。 */
export const setPixivBookmarksRoute: CommandRoute = { command: 'setPixivBookmarks' }
/** 渲染层命令元数据。 */
export const getPixivMeRoute: CommandRoute = { command: 'getPixivMe' }
/** 渲染层命令元数据。 */
export const getUgoiraMetaRoute: CommandRoute = { command: 'getUgoiraMeta' }
/** 渲染层命令元数据。 */
export const convertUgoiraRoute: CommandRoute = { command: 'convertUgoira', timeout: 'long' }
/** 渲染层命令元数据。 */
export const downloadPixivWorksRoute: CommandRoute = {
    command: 'downloadPixivWorks',
    timeout: 'long',
}
/** 渲染层命令元数据。 */
export const getPixivWorkTagsRoute: CommandRoute = { command: 'getPixivWorkTags' }
/** 渲染层命令元数据。 */
export const setPixivWorkTagsRoute: CommandRoute = { command: 'setPixivWorkTags' }
/** 渲染层命令元数据。 */
export const readPixivCacheStatsRoute: CommandRoute = { command: 'readPixivCacheStats' }
/** 渲染层命令元数据。 */
export const clearPixivCacheRoute: CommandRoute = { command: 'clearPixivCache', timeout: 'long' }
/** 渲染层命令元数据。 */
export const listPixivFeedRoute: CommandRoute = { command: 'listPixivFeed' }
/** 渲染层命令元数据。 */
export const searchPixivWorksRoute: CommandRoute = { command: 'searchPixivWorks' }
/** 渲染层命令元数据。 */
export const suggestPixivSearchRoute: CommandRoute = { command: 'suggestPixivSearch' }
/** 渲染层命令元数据。 */
export const listPixivTrendingTagsRoute: CommandRoute = { command: 'listPixivTrendingTags' }
/** 渲染层命令元数据。 */
export const getPixivAuthorRoute: CommandRoute = { command: 'getPixivAuthor' }
/** 渲染层命令元数据。 */
export const refreshPixivAuthorRoute: CommandRoute = { command: 'refreshPixivAuthor' }
/** 渲染层命令元数据。 */
export const setPixivFollowRoute: CommandRoute = { command: 'setPixivFollow' }
/** 渲染层命令元数据。 */
export const listPixivAuthorWorksRoute: CommandRoute = { command: 'listPixivAuthorWorks' }
/** 渲染层命令元数据。 */
export const getPixivTagRoute: CommandRoute = { command: 'getPixivTag' }
/** 渲染层命令元数据。 */
export const refreshPixivTagRoute: CommandRoute = { command: 'refreshPixivTag' }
/** 渲染层命令元数据。 */
export const refreshPixivTagCoversRoute: CommandRoute = { command: 'refreshPixivTagCovers' }
/** 渲染层命令元数据。 */
export const listPixivTagWorksRoute: CommandRoute = { command: 'listPixivTagWorks' }
/** 渲染层命令元数据。 */
export const listPixivCommentsRoute: CommandRoute = { command: 'listPixivComments' }
/** 渲染层命令元数据。 */
export const addPixivCommentRoute: CommandRoute = { command: 'addPixivComment' }
/** 渲染层命令元数据。 */
export const listPixivRecommendedUsersRoute: CommandRoute = { command: 'listPixivRecommendedUsers' }
/** 渲染层命令元数据。 */
export const listPixivRelatedUsersRoute: CommandRoute = { command: 'listPixivRelatedUsers' }
/** 渲染层命令元数据。 */
export const searchPixivUsersRoute: CommandRoute = { command: 'searchPixivUsers' }
/** 渲染层命令元数据。 */
export const listPixivBookmarkTagsRoute: CommandRoute = { command: 'listPixivBookmarkTags' }
/** 渲染层命令元数据。 */
export const listPixivRelatedRoute: CommandRoute = { command: 'listPixivRelated' }
/** 渲染层命令元数据。 */
export const getSettingsRoute: CommandRoute = { command: 'getSettings' }
/** 渲染层命令元数据。 */
export const updateSettingsRoute: CommandRoute = { command: 'updateSettings' }
/** 渲染层命令元数据。 */
export const listTasksRoute: CommandRoute = { command: 'listTasks' }
/** 渲染层命令元数据。 */
export const cancelTaskRoute: CommandRoute = { command: 'cancelTask' }
/** 渲染层命令元数据。 */
export const startTaskRoute: CommandRoute = { command: 'startTask' }
/** 渲染层命令元数据。 */
export const pauseTaskRoute: CommandRoute = { command: 'pauseTask' }
/** 渲染层命令元数据。 */
export const resumeTaskRoute: CommandRoute = { command: 'resumeTask' }
/** 渲染层命令元数据。 */
export const deleteTaskRoute: CommandRoute = { command: 'deleteTask' }
/** 渲染层命令元数据。 */
export const clearTasksRoute: CommandRoute = { command: 'clearTasks' }
/** 渲染层命令元数据。 */
export const getTaskRoute: CommandRoute = { command: 'getTask' }
/** 渲染层命令元数据。 */
export const retryTaskRoute: CommandRoute = { command: 'retryTask' }
/** 渲染层命令元数据。 */
export const listAlbumTagsRoute: CommandRoute = { command: 'listAlbumTags' }
/** 渲染层命令元数据。 */
export const updateAlbumTagRoute: CommandRoute = { command: 'updateAlbumTag' }
/** 渲染层命令元数据。 */
export const deleteAlbumTagRoute: CommandRoute = { command: 'deleteAlbumTag' }
/** 渲染层命令元数据。 */
export const getPixivStatusRoute: CommandRoute = { command: 'getPixivStatus' }
/** 渲染层命令元数据。 */
export const loginPixivRoute: CommandRoute = { command: 'loginPixiv' }
/** 渲染层命令元数据。 */
export const loginPixivCodeRoute: CommandRoute = { command: 'loginPixivCode' }
/** 渲染层命令元数据。 */
export const listMyBookmarksRoute: CommandRoute = { command: 'listMyBookmarks' }
/** 渲染层命令元数据。 */
export const listPixivFollowingRoute: CommandRoute = { command: 'listPixivFollowing' }
/** 渲染层命令元数据。 */
export const listPixivFollowersRoute: CommandRoute = { command: 'listPixivFollowers' }
/** 渲染层命令元数据。 */
export const setPixivConnectionRoute: CommandRoute = { command: 'setPixivConnection' }
/** 渲染层命令元数据。 */
export const testPixivConnectionRoute: CommandRoute = { command: 'testPixivConnection' }
/** 渲染层命令元数据。 */
export const logoutPixivRoute: CommandRoute = { command: 'logoutPixiv' }
/** 渲染层命令元数据。 */
export const purgeTrashRoute: CommandRoute = { command: 'purgeTrash', timeout: 'long' }
/** 渲染层命令元数据。 */
export const startImportRoute: CommandRoute = { command: 'startImport' }

export { buildQueryObject } from './client'
