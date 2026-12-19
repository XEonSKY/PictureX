import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'

/**
 * 流式计算文件 SHA-256。
 *
 * @param path 文件路径
 * @param signal 取消信号
 * @returns 十六进制摘要
 * @throws {Error} 读取失败或取消时抛出
 */
export function hashFile(path: string, signal?: AbortSignal): Promise<string> {
    return new Promise((resolve, reject) => {
        const hash = createHash('sha256')
        const stream = createReadStream(path)
        const onAbort = (): void => {
            stream.destroy(new Error('哈希计算已取消'))
        }
        signal?.addEventListener('abort', onAbort, { once: true })
        stream.on('data', (chunk) => hash.update(chunk))
        stream.on('error', (error) => {
            signal?.removeEventListener('abort', onAbort)
            reject(error)
        })
        stream.on('end', () => {
            signal?.removeEventListener('abort', onAbort)
            resolve(hash.digest('hex'))
        })
    })
}

/**
 * 并发计算多个文件摘要，保持输入顺序。
 *
 * @param paths 文件路径
 * @param concurrency 并发数，默认 4
 * @param signal 取消信号
 * @returns 与输入等长的摘要数组
 */
export async function hashFiles(
    paths: readonly string[],
    concurrency = 4,
    signal?: AbortSignal,
): Promise<string[]> {
    const results = new Array<string>(paths.length)
    let cursor = 0
    const worker = async (): Promise<void> => {
        while (cursor < paths.length) {
            if (signal?.aborted) {
                throw new Error('哈希计算已取消')
            }
            const index = cursor
            cursor += 1
            const path = paths[index]
            if (path !== undefined) {
                results[index] = await hashFile(path, signal)
            }
        }
    }
    const workers = Array.from({ length: Math.min(concurrency, paths.length) }, () => worker())
    await Promise.all(workers)
    return results
}
