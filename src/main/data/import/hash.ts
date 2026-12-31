import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { pipeline } from 'node:stream/promises'

/** 大文件复制/哈希的流缓冲：1MB 减少系统调用次数，同时足以喂满 worker 的哈希线程。 */
const streamHighWaterMark = 1024 * 1024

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
        const stream = createReadStream(path, { highWaterMark: streamHighWaterMark })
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
 * 流式复制文件，不计算摘要。
 *
 * 调用方已从已知哈希缓存拿到未变更源文件的摘要时使用：只保留复制本身的一次读取，
 * 不再为同一份字节重复做 SHA-256。失败或取消时由调用方清理目标临时文件。
 *
 * @param sourcePath 源文件路径
 * @param destinationPath 目标临时文件路径
 * @param signal 取消信号
 * @returns 无
 * @throws {Error} 读取、写入失败或取消时抛出
 */
export async function copyFileOnly(
    sourcePath: string,
    destinationPath: string,
    signal?: AbortSignal,
): Promise<void> {
    if (signal?.aborted) {
        throw new Error('复制已取消')
    }
    await pipeline(
        createReadStream(sourcePath, { highWaterMark: streamHighWaterMark }),
        createWriteStream(destinationPath, { highWaterMark: streamHighWaterMark }),
        { signal },
    )
}

/**
 * 把源文件流式复制到目标临时文件，并在同一遍读取中计算 SHA-256。
 *
 * 目标文件由调用方负责在失败后清理；取消时流会中断并拒绝。
 *
 * @param sourcePath 源文件路径
 * @param destinationPath 目标临时文件路径
 * @param signal 取消信号
 * @returns 十六进制摘要
 * @throws {Error} 读取、写入失败或取消时抛出
 */
export async function copyFileAndHash(
    sourcePath: string,
    destinationPath: string,
    signal?: AbortSignal,
): Promise<string> {
    if (signal?.aborted) {
        throw new Error('哈希计算已取消')
    }
    const hash = createHash('sha256')
    const source = createReadStream(sourcePath, { highWaterMark: streamHighWaterMark })
    source.on('data', (chunk) => hash.update(chunk))
    await pipeline(
        source,
        createWriteStream(destinationPath, { highWaterMark: streamHighWaterMark }),
        { signal },
    )
    return hash.digest('hex')
}
