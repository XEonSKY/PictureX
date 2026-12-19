export {
    attachTag,
    createOrGetTag,
    detachTag,
    listGlobalTags,
    listTags,
    mergeTags,
    normalizeTagKey,
    normalizeTagStore,
    setTagDisplayName,
} from './tags'
export type { CreateTagInput, TagOrigin, TagRow } from './tags'
export {
    applyAssetTagIds,
    applyAssetTags,
    deleteTag,
    getAssetTags,
    listAssetTagIds,
    mergeAssetTagIds,
    mergeAssetTags,
    removeAssetTagIds,
    removeAssetTags,
    renameTag,
    resolveTagIds,
    searchTags,
} from './asset-tags'
