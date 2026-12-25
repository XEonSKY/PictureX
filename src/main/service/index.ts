/**
 * PictureX 运行基础设施。
 *
 * 只放与业务无关的宿主能力：分组配置存储、Cordis 模块宿主等。
 */
export { configGroups } from './config/groups'

export {
    ConfigStore,
    clearConfigStoreCache,
    configVersion,
    createConfigStore,
    getConfigStore,
    readConfigFile,
    writeConfigDataDir,
} from './config/store'

export { setRuntimeLogger } from './logger'
