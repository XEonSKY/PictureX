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

/** 可选的哈希计算 worker 执行器：配置后大文件哈希离开主线程。 */
let hashTaskRunner: ((path: string, signal?: AbortSignal) => Promise<string>) | null = null

/**
 * 注入哈希计算池执行器。
 *
 * @param runner 执行器；传 null 回退本地流式哈希
 * @returns 无
 */
export function configureHashTaskRunner(
    runner: ((path: string, signal?: AbortSignal) => Promise<string>) | null,
): void {
    hashTaskRunner = runner
}

/**
 * 优先在计算 worker 计算文件 SHA-256，不可用或异常时回退本地流式哈希。
 *
 * @param path 文件路径
 * @param signal 取消信号
 * @returns 十六进制摘要
 */
export async function hashFilePreferred(path: string, signal?: AbortSignal): Promise<string> {
    if (!hashTaskRunner) {
        return hashFile(path, signal)
    }
    try {
        return await hashTaskRunner(path, signal)
    } catch (error) {
        if (signal?.aborted === true) {
            throw error
        }
        return hashFile(path, signal)
    }
}
