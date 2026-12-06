import { resolve } from 'node:path'
import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'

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
        find: /^@picturex\/ui\/tokens\.css$/,
        replacement: resolve(packagesDir, 'ui/src/tokens.css'),
    },
    { find: /^@picturex\/ui\/(.*)$/, replacement: resolve(packagesDir, 'ui/src/$1') },
    { find: /^@picturex\/ui$/, replacement: resolve(packagesDir, 'ui/src/index.ts') },
]

export default defineConfig({
    root: import.meta.dirname,
    plugins: [vue()],
    resolve: { alias: workspaceAlias },
    build: {
        outDir: resolve(repoRoot, 'dist/out/web'),
        emptyOutDir: true,
        rollupOptions: {
            input: {
                index: resolve(import.meta.dirname, 'index.html'),
                'plugin-runtime': resolve(import.meta.dirname, 'plugin-runtime.ts'),
            },
            preserveEntrySignatures: 'strict',
            output: {
                entryFileNames: (chunk) =>
                    chunk.name === 'plugin-runtime'
                        ? 'plugin-runtime.js'
                        : 'assets/[name]-[hash].js',
                chunkFileNames: 'assets/[name]-[hash].js',
                assetFileNames: 'assets/[name]-[hash][extname]',
            },
        },
    },
})
