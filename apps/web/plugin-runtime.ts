/**
 * 外部渲染层插件的运行时入口。
 *
 * 页面里的静态 import map 把 `@picturex/plugin-sdk`、`@xeonsky/app-ui`、
 * `@picturex/ui` 与 `vue` 全部映射到本入口的构建产物
 * `assets/plugin-sdk-entry.js`（固定文件名，不带哈希），插件因此复用宿主的
 * Vue 实例与 `Px*` 组件，不会打包第二份运行时。
 *
 * 该入口必须独立构建：桌面与 Web 两个 vite 配置都把它列为
 * `plugin-sdk-entry` 入口，并用 `entryFileNames` 钉死文件名；
 * import map 无法引用带哈希的产物。
 */
// `export *` 不会转发默认导出；插件里 `import Vue from '…'/` 依赖这一行。
export { default } from '@picturex/plugin-sdk'
export * from '@picturex/plugin-sdk'
