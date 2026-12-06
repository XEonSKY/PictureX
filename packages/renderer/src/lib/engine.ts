/**
 * 渲染层引擎客户端入口：请求信封、错误封装与按域拆分的接口函数。
 *
 * 具体接口按领域放在 `api/` 下，这里只做统一出口，调用方无需关心拆分。
 */
export * from './api/core'
export * from './api/albums'
export * from './api/assets'
export * from './api/tasks'
export * from './api/settings'
export * from './api/tags'
export * from './api/files'
export * from './api/ai'
export * from './api/system'
export * from './api/imports'
export * from './api/plugins'
export * from './api/sync'
