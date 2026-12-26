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
        if (signal?.aborted) {
            reject(new Error('哈希计算已取消'))
            return
        }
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
