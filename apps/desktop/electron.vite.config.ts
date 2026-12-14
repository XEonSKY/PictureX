import { existsSync, readFileSync, statSync } from 'node:fs'
import { extname, resolve, sep } from 'node:path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import vue from '@vitejs/plugin-vue'
import { pluginRuntimeDevEntry } from '../web/vite-plugins/plugin-runtime-dev'

const repoRoot = resolve(__dirname, '../..')
const webRoot = resolve(__dirname, '../web')
const packagesDir = resolve(repoRoot, 'packages')

/** 开发模式插件根目录：与引擎默认数据目录保持一致。 */
const devPluginsRoot = resolve(repoRoot, '.dev/data/plugins')

/** 开发中间件使用的扩展名到内容类型映射。 */
const pluginMimeTypes: Record<string, string> = {
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
}

/**
 * 工作区别名。
 *
 * 必须用正则逐段匹配：字符串前缀别名会把 `@picturex/core/media/x`
 * 替换成 `.../core/src/index.ts/media/x`，导致打包解析失败。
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
    { find: /^@picturex\/engine$/, replacement: resolve(packagesDir, 'engine/src/index.ts') },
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
    { find: /^@picturex\/runtime$/, replacement: resolve(packagesDir, 'runtime/src/index.ts') },
    {
        find: /^@picturex\/renderer\/(.*)$/,
        replacement: resolve(packagesDir, 'renderer/src/$1'),
    },
    {
        find: /^@picturex\/renderer$/,
        replacement: resolve(packagesDir, 'renderer/src/index.ts'),
    },
    {
        find: /^@xeonsky\/app-ui\/tokens\.css$/,
        replacement: resolve(packagesDir, 'app-ui/src/tokens.css'),
    },
    { find: /^@xeonsky\/app-ui\/(.*)$/, replacement: resolve(packagesDir, 'app-ui/src/$1') },
    { find: /^@xeonsky\/app-ui$/, replacement: resolve(packagesDir, 'app-ui/src/index.ts') },
    { find: /^@xeonsky\/app-shell\/(.*)$/, replacement: resolve(packagesDir, 'app-shell/src/$1') },
    { find: /^@xeonsky\/app-shell$/, replacement: resolve(packagesDir, 'app-shell/src/index.ts') },
]

export default defineConfig({
    main: {
        plugins: [
            externalizeDepsPlugin({
                exclude: [
                    '@picturex/contracts',
                    '@picturex/core',
                    '@picturex/engine',
                    '@picturex/plugin-api',
                    '@picturex/plugin-pixiv',
                    '@picturex/plugin-viewer',
                    '@picturex/runtime',
                    'electron-updater',
                    'es-toolkit',
                ],
            }),
        ],
        resolve: { alias: workspaceAlias },
        build: {
            outDir: resolve(repoRoot, 'dist/out/desktop/main'),
            rollupOptions: {
                input: {
                    index: resolve(__dirname, 'src/main/index.ts'),
                    engine: resolve(__dirname, 'src/engine-entry.ts'),
                    'hash-worker': resolve(__dirname, 'src/hash-worker.ts'),
                    'analyze-worker': resolve(__dirname, 'src/analyze-worker.ts'),
                },
            },
        },
    },
    preload: {
        plugins: [externalizeDepsPlugin({ exclude: ['@picturex/contracts'] })],
        resolve: { alias: workspaceAlias },
        build: {
            outDir: resolve(repoRoot, 'dist/out/desktop/preload'),
            rollupOptions: {
                input: resolve(__dirname, 'src/preload/index.ts'),
            },
        },
    },
    renderer: {
        // 前端宿主在 apps/web，桌面与浏览器共用同一份 Vue 代码。
        root: webRoot,
        plugins: [vue(), pluginRuntimeDevEntry()],
        resolve: { alias: workspaceAlias },
        server: {
            configureServer(server) {
                server.middlewares.use((request, response, next) => {
                    const url = request.url ?? ''
                    if (!url.startsWith('/__plugins/')) {
                        next()
                        return
                    }
                    let relative: string
                    try {
                        relative =
                            decodeURIComponent(url.slice('/__plugins/'.length)).split('?')[0] ?? ''
                    } catch {
                        response.statusCode = 400
                        response.end('Bad Request')
                        return
                    }
                    const file = resolve(devPluginsRoot, relative)
                    if (
                        file !== devPluginsRoot &&
                        !file.toLowerCase().startsWith(`${devPluginsRoot.toLowerCase()}${sep}`)
                    ) {
                        response.statusCode = 403
                        response.end('Forbidden')
                        return
                    }
                    if (!existsSync(file) || !statSync(file).isFile()) {
                        response.statusCode = 404
                        response.end('Not Found')
                        return
                    }
                    response.setHeader(
                        'Content-Type',
                        pluginMimeTypes[extname(file).toLowerCase()] ?? 'application/octet-stream',
                    )
                    response.end(readFileSync(file))
                })
            },
        },
        build: {
            outDir: resolve(repoRoot, 'dist/out/desktop/renderer'),
            // 渲染产物每次重建：旧版遗留的根目录 plugin-runtime.js 会让外部插件
            // 解析到另一份运行时副本，必须随构建清掉。
            emptyOutDir: true,
            rollupOptions: {
                input: {
                    index: resolve(webRoot, 'index.html'),
                    // import map 的目标文件名必须稳定，只能作为独立入口构建。
                    'plugin-sdk-entry': resolve(webRoot, 'plugin-runtime.ts'),
                },
                preserveEntrySignatures: 'strict',
                output: {
                    entryFileNames: (chunk) =>
                        chunk.name === 'plugin-sdk-entry'
                            ? 'assets/plugin-sdk-entry.js'
                            : 'assets/[name]-[hash].js',
                    chunkFileNames: 'assets/[name]-[hash].js',
                    assetFileNames: 'assets/[name]-[hash][extname]',
                },
            },
        },
    },
})
