import { createAppRegistry } from '@xeonsky/app-shell'

/**
 * 宿主共享的应用外壳注册表。
 *
 * App 负责注册内置页面与插件贡献，设置页与其它宿主模块读取同一份贡献，
 * 避免内置能力与插件能力各走一套注册路径。
 */
export const appRegistry = createAppRegistry()
