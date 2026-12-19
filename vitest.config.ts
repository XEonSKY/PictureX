import vue from '@vitejs/plugin-vue'
import { defineConfig } from 'vitest/config'

/**
 * 测试配置（5-15：projects 分域 + 显式 testTimeout）。
 *
 * 测试目录与 src 对齐：test/main（引擎/主进程）、test/preload、test/scripts 用 node 环境，
 * test/renderer（组件、util、contracts、pixiv）用 happy-dom；不再依赖文件头 pragma 切环境。
 * Vue 插件只挂在需要的 project。
 */
export default defineConfig({
    plugins: [vue()],
    test: {
        // 两个 project 并发跑全量时,多核全开会挤占 sharp/ffmpeg 的原生线程,压低并发换稳定。
        maxWorkers: '50%',
        testTimeout: 60_000,
        projects: [
            {
                test: {
                    name: 'engine',
                    environment: 'node',
                    include: [
                        'test/main/**/*.test.ts',
                        'test/preload/**/*.test.ts',
                        'test/scripts/**/*.test.ts',
                    ],
                    exclude: [
                        '**/node_modules/**',
                        // 30s 墙钟压力测试移出默认门禁，改由 `npm run test:stress` 单独跑（BLD-09）。
                        'test/main/engine/stress-session.test.ts',
                    ],
                },
            },
            {
                test: {
                    name: 'renderer',
                    environment: 'happy-dom',
                    include: ['test/renderer/**/*.test.ts'],
                    exclude: ['**/node_modules/**'],
                },
            },
        ],
    },
})
