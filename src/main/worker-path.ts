/**
 * 解析构建输出目录中的 worker 入口文件。
 *
 * 主进程与各类 worker（worker_threads / 计算子进程）共用同一套定位规则：worker 与入口同目录；
 * 打包后优先取 asar 外的解包文件（见 electron-builder 的 asarUnpack）。
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * 解析 worker 绝对路径。
 *
 * @param file worker 文件名，如 hash-worker.js / decode-worker.js
 * @returns 绝对路径；文件缺失时返回 null
 */
export function resolveBuiltWorkerPath(file: string): string | null {
    try {
        const directory =
            typeof __dirname === 'string' ? __dirname : fileURLToPath(new URL('.', import.meta.url))
        const candidate = join(directory, file)
        const unpacked = candidate.split('app.asar').join('app.asar.unpacked')
        if (unpacked !== candidate && existsSync(unpacked)) {
            return unpacked
        }
        return existsSync(candidate) ? candidate : null
    } catch {
        return null
    }
}
