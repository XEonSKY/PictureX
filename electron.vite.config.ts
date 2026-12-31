import { resolve } from 'node:path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import vue from '@vitejs/plugin-vue'

const repoRoot = __dirname

export default defineConfig(({ command }) => {
    // 生产构建关闭 sourcemap：`dist/out/desktop/**` 与 `.map` 全部进 asar、可被 app:// 读取，
    // 随包分发等于把完整源码、内部路径、注释与内联常量一起交给解包者（SEC-09）。
    // 开发/serve 仍保留 sourcemap 以便断点调试。
    const sourcemap = command !== 'build'
    return {
        main: {
            // Pixiv OAuth 采用 PIXEZ 同款内置公开客户端常量（见 src/main/domain/pixiv/oauth.ts），不再走构建期注入。
            plugins: [
                externalizeDepsPlugin({
                    // zod 被打进 main/worker bundle，运行时不再依赖解包 node_modules/zod。
                    exclude: ['electron-updater', 'es-toolkit', 'zod'],
                }),
            ],
            build: {
                outDir: resolve(repoRoot, 'dist/out/desktop/main'),
                sourcemap,
                rollupOptions: {
                    input: {
                        index: resolve(__dirname, 'src/main/index.ts'),
                        'hash-worker': resolve(
                            __dirname,
                            'src/main/compute/workers/hash.worker.ts',
                        ),
                        'analyze-worker': resolve(
                            __dirname,
                            'src/main/compute/workers/analyze.worker.ts',
                        ),
                        'decode-worker': resolve(
                            __dirname,
                            'src/main/compute/workers/decode.worker.ts',
                        ),
                        'encode-worker': resolve(
                            __dirname,
                            'src/main/compute/workers/encode.worker.ts',
                        ),
                        'query-worker': resolve(__dirname, 'src/main/query/query-worker.ts'),
                    },
                },
            },
        },
        preload: {
            // 沙箱化 preload 运行时无法 require node_modules，必须把契约及其 zod 依赖一并打进 preload bundle。
            plugins: [externalizeDepsPlugin({ exclude: ['zod'] })],
            build: {
                outDir: resolve(repoRoot, 'dist/out/desktop/preload'),
                sourcemap,
                rollupOptions: {
                    input: resolve(__dirname, 'src/preload/index.ts'),
                },
            },
        },
        renderer: {
            // 渲染真源已并入 src/renderer；index.html 在仓库根。
            root: __dirname,
            plugins: [vue()],
            build: {
                outDir: resolve(repoRoot, 'dist/out/desktop/renderer'),
                sourcemap,
                emptyOutDir: true,
                rollupOptions: {
                    input: {
                        index: resolve(__dirname, 'index.html'),
                        viewer: resolve(__dirname, 'viewer.html'),
                    },
                },
            },
        },
    }
})
