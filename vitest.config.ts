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
            // 门槛按下限设置：低于当前基线 3–5 个百分点，防止覆盖率明显回退。
            thresholds: {
                statements: 75,
                // Linux CI 的平台分支比本地少，函数覆盖率会在 73.9%–74.1% 浮动。
                functions: 73.5,
                branches: 65,
                // 关键路径单独收紧；业务改坏合并/存储/标签时先在这里报警。
                'packages/core/src/database/**': {
                    statements: 90,
                    functions: 95,
                    branches: 80,
                },
                'packages/core/src/tags/**': {
                    statements: 85,
                    functions: 90,
                    branches: 80,
                },
                'packages/runtime/src/config/**': {
                    statements: 80,
                    functions: 85,
                    branches: 68,
                },
            },
        },
    },
})
