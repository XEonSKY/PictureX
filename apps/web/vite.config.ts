import { resolve } from 'node:path'
import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { pluginRuntimeDevEntry } from './vite-plugins/plugin-runtime-dev'

const repoRoot = resolve(import.meta.dirname, '../..')
const packagesDir = resolve(repoRoot, 'packages')

/**
 * 工作区别名。
 *
 * 与桌面构建共用同一组映射；字符串前缀别名会错误拼接子路径，
 * 因此全部按正则逐段匹配。
 */
const workspaceAlias = [
    {
        find: /^@picturex\/contracts\/signing$/,
        replacement: resolve(packagesDir, 'contracts/src/signing.ts'),
    },
    {
        find: /^@picturex\/contracts\/window-api$/,
        replacement: resolve(packagesDir, 'contracts/src/window-api.ts'),
    },
    { find: /^@picturex\/contracts\/(.*)$/, replacement: resolve(packagesDir, 'contracts/src/$1') },
    { find: /^@picturex\/contracts$/, replacement: resolve(packagesDir, 'contracts/src/index.ts') },
    {
        find: /^@picturex\/core\/db$/,
        replacement: resolve(packagesDir, 'core/src/database/index.ts'),
    },
    {
        find: /^@picturex\/core\/db\/(.*)$/,
        replacement: resolve(packagesDir, 'core/src/database/$1'),
    },
    { find: /^@picturex\/core\/(.*)$/, replacement: resolve(packagesDir, 'core/src/$1') },
    { find: /^@picturex\/core$/, replacement: resolve(packagesDir, 'core/src/index.ts') },
    {
        find: /^@picturex\/plugin-api$/,
        replacement: resolve(packagesDir, 'plugin-api/src/index.ts'),
    },
    {
        find: /^@picturex\/plugin-sdk$/,
        replacement: resolve(packagesDir, 'plugin-sdk/src/index.ts'),
    },
    {
        find: /^@picturex\/plugin-pixiv\/(.*)$/,
        replacement: resolve(packagesDir, 'plugin-pixiv/src/$1'),
    },
    {
        find: /^@picturex\/plugin-pixiv$/,
        replacement: resolve(packagesDir, 'plugin-pixiv/src/index.ts'),
    },
    {
        find: /^@picturex\/plugin-viewer\/(.*)$/,
        replacement: resolve(packagesDir, 'plugin-viewer/src/$1'),
    },
    {
        find: /^@picturex\/plugin-viewer$/,
        replacement: resolve(packagesDir, 'plugin-viewer/src/index.ts'),
    },
    { find: /^@picturex\/renderer\/(.*)$/, replacement: resolve(packagesDir, 'renderer/src/$1') },
    { find: /^@picturex\/renderer$/, replacement: resolve(packagesDir, 'renderer/src/index.ts') },
    {
        find: /^@xeonsky\/app-ui\/tokens\.css$/,
        replacement: resolve(packagesDir, 'app-ui/src/tokens.css'),
    },
    { find: /^@xeonsky\/app-ui\/(.*)$/, replacement: resolve(packagesDir, 'app-ui/src/$1') },
    { find: /^@xeonsky\/app-ui$/, replacement: resolve(packagesDir, 'app-ui/src/index.ts') },
    { find: /^@xeonsky\/app-shell\/(.*)$/, replacement: resolve(packagesDir, 'app-shell/src/$1') },
    { find: /^@xeonsky\/app-shell$/, replacement: resolve(packagesDir, 'app-shell/src/index.ts') },
]

/**
 * 按包拆分产物。
 *
 * 宿主页面静态引入全部页面与插件，单个 entry 会膨胀到 1MB 以上；
 * 这里把框架、组件库、共享渲染层与插件各自成块，便于并行加载与长缓存。
 *
 * @param id 模块绝对路径
 * @returns 分组名；返回 undefined 时交给默认策略
 */
function chunkOf(id: string): string | undefined {
    const normalized = id.replaceAll('\\', '/')
    if (!normalized.includes('/node_modules/') && !normalized.includes('/packages/')) {
        return undefined
    }
    const nodeModules = normalized.lastIndexOf('/node_modules/')

    if (nodeModules >= 0) {
        const rest = normalized.slice(nodeModules + '/node_modules/'.length)
        const segments = rest.split('/')
        const firstName = segments[0] ?? ''
        const packageName = firstName.startsWith('@')
            ? firstName + '/' + (segments[1] ?? '')
            : firstName
        if (packageName === 'antdv-next' || packageName.startsWith('@ant-design/')) {
            return 'vendor-antdv'
        }
        if (
            packageName === 'vue' ||
            packageName.startsWith('@vue/') ||
            packageName === 'vue-router'
        ) {
            return 'vendor-vue'
        }
        return 'vendor'
    }
    if (normalized.includes('/packages/plugin-pixiv/')) {
        return 'plugin-pixiv'
    }
    if (normalized.includes('/packages/plugin-viewer/')) {
        return 'plugin-viewer'
    }
    if (normalized.includes('/packages/renderer/')) {
        return 'renderer'
    }
    if (normalized.includes('/packages/app-ui/') || normalized.includes('/packages/app-shell/')) {
        return 'app-ui'
    }
    if (
        normalized.includes('/packages/contracts/') ||
        normalized.includes('/packages/plugin-api/')
    ) {
        return 'contracts'
    }
    if (normalized.includes('/packages/plugin-sdk/') || normalized.includes('/packages/runtime/')) {
        return 'plugin-sdk'
    }
    if (normalized.includes('/apps/web/')) {
        return 'web-app'
    }
    return 'app'
}

export default defineConfig({
    root: import.meta.dirname,
    plugins: [vue(), pluginRuntimeDevEntry()],
    resolve: { alias: workspaceAlias },
    build: {
        outDir: resolve(repoRoot, 'dist/out/web'),
        // UI 组件库（antdv-next）自身约 900KB，压缩后 270KB 且长期不变；
        // 业务代码已按包拆块，这里只把库的体积阈值放宽到 1MB。
        chunkSizeWarningLimit: 1024,
        emptyOutDir: true,
        rollupOptions: {
            input: {
                index: resolve(import.meta.dirname, 'index.html'),
                // import map 的目标文件名必须稳定，只能作为独立入口构建。
                'plugin-sdk-entry': resolve(import.meta.dirname, 'plugin-runtime.ts'),
            },
            preserveEntrySignatures: 'strict',
            output: {
                manualChunks: chunkOf,
                // 插件运行时入口不参与共享依赖拆块：同一份 Vue 实例必须只有一份。
                entryFileNames: (chunk) =>
                    chunk.name === 'plugin-sdk-entry'
                        ? 'assets/plugin-sdk-entry.js'
                        : 'assets/[name]-[hash].js',
                chunkFileNames: 'assets/[name]-[hash].js',
                assetFileNames: 'assets/[name]-[hash][extname]',
            },
        },
    },
})
