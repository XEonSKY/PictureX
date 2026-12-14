/**
 * PictureX 运行基础设施。
 *
 * 只放与业务无关的宿主能力：分组配置存储、Cordis 插件宿主等。
 */
export { configGroupNames, configGroups, configKeyToPath, configPathToKey } from './config/groups'
export type {
    ConfigGroup,
    ConfigPath,
    FlatKeyOf,
    GroupFieldKey,
    GroupSettingsKey,
    ValueOfPath,
} from './config/groups'
export {
    ConfigStore,
    clearConfigStoreCache,
    configVersion,
    createConfigStore,
    getConfigStore,
    readConfigFile,
    writeConfigDataDir,
    writeConfigFile,
} from './config/store'
export type { ConfigChangeListener, ConfigFileContent, ConfigStoreOptions } from './config/store'
export { createPluginHost } from './plugin/host'
export { runtimeLogger, setRuntimeLogger } from './logger'
export type { RuntimeLogger } from './logger'
export type { PluginDefinition, PluginHost, PluginHostOptions } from './plugin/host'
export type { Component, Context, Fiber } from 'cordis'
export {
    ConfigService,
    LoggerService,
    PluginRegistryService,
    consoleLogger,
} from './plugin/services'
export type { HostLogger, PluginInfo, PluginStatus } from './plugin/services'
