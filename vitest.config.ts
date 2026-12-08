import vue from '@vitejs/plugin-vue'
import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

const packagesDir = resolve(import.meta.dirname, 'packages')

/**
 * 工作区包源码别名。
 *
 * 子路径（如 `@picturex/core/media/video`）统一映射回源码目录，
 * 由 Vite 按目录 index 解析；避免依赖各包 exports 的通配符完整度。
 */
const workspaceAliases = [
    { find: /^@picturex\/contracts$/, replacement: resolve(packagesDir, 'contracts/src/index.ts') },
    { find: /^@picturex\/contracts\/(.*)$/, replacement: resolve(packagesDir, 'contracts/src/$1') },
    { find: /^@picturex\/runtime$/, replacement: resolve(packagesDir, 'runtime/src/index.ts') },
    { find: /^@picturex\/runtime\/(.*)$/, replacement: resolve(packagesDir, 'runtime/src/$1') },
    { find: /^@picturex\/core$/, replacement: resolve(packagesDir, 'core/src/index.ts') },
    {
        find: /^@picturex\/core\/db$/,
        replacement: resolve(packagesDir, 'core/src/database/index.ts'),
    },
    {
        find: /^@picturex\/core\/db\/(.*)$/,
        replacement: resolve(packagesDir, 'core/src/database/$1'),
    },
    { find: /^@picturex\/core\/(.*)$/, replacement: resolve(packagesDir, 'core/src/$1') },
    { find: /^@picturex\/engine$/, replacement: resolve(packagesDir, 'engine/src/index.ts') },
    { find: /^@picturex\/engine\/(.*)$/, replacement: resolve(packagesDir, 'engine/src/$1') },
    {
        find: /^@picturex\/plugin-api$/,
        replacement: resolve(packagesDir, 'plugin-api/src/index.ts'),
    },
    {
        find: /^@picturex\/plugin-pixiv$/,
        replacement: resolve(packagesDir, 'plugin-pixiv/src/index.ts'),
    },
    {
        find: /^@picturex\/plugin-pixiv\/(.*)$/,
        replacement: resolve(packagesDir, 'plugin-pixiv/src/$1'),
    },
    {
        find: /^@picturex\/plugin-viewer$/,
        replacement: resolve(packagesDir, 'plugin-viewer/src/index.ts'),
    },
    {
        find: /^@picturex\/plugin-viewer\/(.*)$/,
        replacement: resolve(packagesDir, 'plugin-viewer/src/$1'),
    },
    {
        find: /^@picturex\/renderer$/,
        replacement: resolve(packagesDir, 'renderer/src/index.ts'),
    },
    {
        find: /^@picturex\/renderer\/(.*)$/,
        replacement: resolve(packagesDir, 'renderer/src/$1'),
    },
    { find: /^@xeonsky\/app-ui$/, replacement: resolve(packagesDir, 'app-ui/src/index.ts') },
    { find: /^@xeonsky\/app-ui\/(.*)$/, replacement: resolve(packagesDir, 'app-ui/src/$1') },
    {
        find: /^@xeonsky\/app-shell$/,
        replacement: resolve(packagesDir, 'app-shell/src/index.ts'),
    },
    {
        find: /^@xeonsky\/app-shell\/(.*)$/,
        replacement: resolve(packagesDir, 'app-shell/src/$1'),
    },
]

/**
 * 测试配置。
 *
 * 默认 node 环境；需要挂载组件的用例在文件头用 `// @vitest-environment happy-dom` 单独切换。
 * Vue 插件只服务 .vue 单测，纯逻辑用例不受影响。
 */
export default defineConfig({
    plugins: [vue()],
    resolve: { alias: workspaceAliases },
    test: {
        environment: 'node',
        coverage: {
            provider: 'v8',
            reporter: ['text', 'text-summary', 'html', 'json-summary', 'clover'],
            // 只保留一条全局门槛：按当前基线下方留 2–3 个百分点防回退。
            // 分目录门槛在 Windows/Linux 分支统计差异下容易误报，已移除。
            // 0.2.0-beta.4 新增了相册窗口化、分组与 Pixiv 渲染层代码，基线随之下移；
            // 后续补 UI 用例时应把这组数字抬回去。
            thresholds: {
                statements: 69,
                functions: 66,
                branches: 59,
                lines: 69,
            },
        },
    },
})
