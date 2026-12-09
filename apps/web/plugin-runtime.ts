/**
 * 外部渲染层插件的运行时入口。
 *
 * 构建产物固定为 `plugin-runtime.js`，通过 import map 映射 `@picturex/plugin-sdk`；
 * 插件因此复用宿主的 Vue 实例与 `Px*` 组件，不会打包第二份运行时。
 */
export * from '@picturex/plugin-sdk'
