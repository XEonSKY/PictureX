import type { Settings } from '../../../renderer/contracts'

/**
 * 配置分组定义。
 *
 * 外层键是 `config.json` 中的分组名，内层键是分组内的字段名，
 * 值是契约里的扁平设置键。持久化时按该结构写出，运行时通过点路径读写。
 */
export const configGroups = {
    appearance: {
        theme: 'theme',
        accentColor: 'accentColor',
        language: 'language',
        advancedVisuals: 'advancedVisuals',
    },
    browsing: {
        thumbnailQuality: 'thumbnailQuality',
        thumbnailCacheLimitGb: 'thumbnailCacheLimitGb',
        strictThumbnails: 'strictThumbnails',
        lowResourceMode: 'lowResourceMode',
        concurrencyLimit: 'concurrencyLimit',
        deviceProfile: 'deviceProfile',
        defaultSort: 'defaultSort',
        defaultDirection: 'defaultDirection',
        similarThreshold: 'similarThreshold',
        confirmBeforeDelete: 'confirmBeforeDelete',
        autoResumeTasks: 'autoResumeTasks',
    },
    viewer: {
        defaultZoom: 'viewerDefaultZoom',
        videoMutedByDefault: 'videoMutedByDefault',
    },
    network: {
        proxyMode: 'proxyMode',
        proxyProtocol: 'proxyProtocol',
        proxyHost: 'proxyHost',
        proxyPort: 'proxyPort',
        proxyScope: 'proxyScope',
        proxyModules: 'proxyModules',
    },
    pixiv: {
        connection: 'pixivConnection',
        downloadTargetMode: 'pixivDownloadTargetMode',
        downloadAlbumId: 'pixivDownloadAlbumId',
        downloadDir: 'pixivDownloadDir',
        ugoiraToGif: 'pixivUgoiraToGif',
        autoBookmarkAfterDownload: 'pixivAutoBookmarkAfterDownload',
        bookmarkRestrict: 'pixivBookmarkRestrict',
        syncPace: 'pixivSyncPace',
        syncPaused: 'pixivSyncPaused',
        imageHost: 'pixivImageHost',
        showR18: 'pixivShowR18',
        blurSensitive: 'pixivBlurSensitive',
        hiddenTags: 'pixivHiddenTags',
        hiddenAuthors: 'pixivHiddenAuthors',
        hideAiWorks: 'pixivHideAiWorks',
    },
    updates: {
        auto: 'autoUpdate',
        channel: 'updateChannel',
    },
    window: {
        hardwareAcceleration: 'hardwareAcceleration',
        followSystemScale: 'followSystemScale',
        closeToTray: 'closeToTray',
        launchAtLogin: 'launchAtLogin',
        startMinimized: 'startMinimized',
    },
    keybindings: {
        keybindings: 'keybindings',
    },
    developer: {
        developerMode: 'developerMode',
        debugApiPort: 'debugApiPort',
    },
    system: {
        logLevel: 'logLevel',
        logRetentionDays: 'logRetentionDays',
    },
} as const satisfies Record<string, Record<string, keyof Settings>>

/** 配置分组名。 */
export type ConfigGroup = keyof typeof configGroups

/** 分组内的字段名。 */
type GroupFieldKey<G extends ConfigGroup> = keyof (typeof configGroups)[G] & string

/** 分组字段到扁平设置键的映射约束。 */
type GroupFieldMap = {
    readonly [G in ConfigGroup]: Readonly<Record<GroupFieldKey<G>, keyof Settings>>
}

/** 分组内的扁平设置键。 */
export type GroupSettingsKey<G extends ConfigGroup> = GroupFieldMap[G][GroupFieldKey<G>]

/** 点路径：`分组.字段`。 */
export type ConfigPath = {
    [G in ConfigGroup]: `${G}.${GroupFieldKey<G>}`
}[ConfigGroup]

/** 点路径对应的扁平设置键。 */
type FlatKeyOf<P extends ConfigPath> = P extends `${infer G}.${infer F}`
    ? G extends ConfigGroup
        ? F extends GroupFieldKey<G>
            ? (typeof configGroups)[G][F]
            : never
        : never
    : never

/** 点路径对应的值类型。 */
export type ValueOfPath<P extends ConfigPath> = Settings[FlatKeyOf<P>]

/** 全部配置分组名，按声明顺序排列。 */
export const configGroupNames = Object.keys(configGroups) as ConfigGroup[]

/** 点路径到扁平设置键的运行时映射。 */
export const configPathToKey = Object.fromEntries(
    configGroupNames.flatMap((group) =>
        Object.entries(configGroups[group] as Record<string, keyof Settings>).map(
            ([field, key]) => [`${group}.${field}`, key],
        ),
    ),
) as Record<ConfigPath, keyof Settings>

/** 扁平设置键到点路径的运行时映射。 */
export const configKeyToPath = Object.fromEntries(
    Object.entries(configPathToKey).map(([path, key]) => [key, path]),
) as Record<keyof Settings, ConfigPath>
