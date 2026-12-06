import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import writeFileAtomic from 'write-file-atomic'
import { readErrorCode } from './error-code'

/** 可重试的文件系统错误码：目标被占用或权限瞬时不足。 */
const retryableCodes = new Set(['EBUSY', 'EPERM', 'EACCES'])

/**
 * 原子写入 JSON：先写临时文件并 fsync，再改名覆盖，最多重试 3 次。
 *
 * 覆盖前把旧文件保留为 `<path>.bak`；临时文件由 write-file-atomic 负责清理。
 *
 * @param filePath 目标文件绝对路径
 * @param value 可 JSON 序列化的值
 * @returns 无
 * @throws {Error} 重试耗尽或非可重试错误时抛出
 */
export function writeJsonAtomic(filePath: string, value: unknown): void {
    const payload = `${JSON.stringify(value, null, 4)}\n`
    const backup = `${filePath}.bak`
    let lastError: unknown
    for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
            if (existsSync(filePath)) {
                try {
                    writeFileSync(backup, readFileSync(filePath))
                } catch {
                    // 备份失败不阻断主写入。
                }
            }
            writeFileAtomic.sync(filePath, payload)
            return
        } catch (error) {
            lastError = error
            const code = readErrorCode(error)
            if (!code || !retryableCodes.has(code)) {
                throw error
            }
        }
    }
    throw lastError instanceof Error ? lastError : new Error('写入 JSON 失败')
}

/**
 * 读取 JSON；主文件损坏或缺失时回退 `.bak`。
 *
 * @param filePath 目标文件绝对路径
 * @param fallback 两者都不可用时的返回值
 * @returns 解析结果或兜底值
 */
export function readJsonWithBackup<T>(filePath: string, fallback: T): T {
    for (const candidate of [filePath, `${filePath}.bak`]) {
        try {
            if (!existsSync(candidate)) {
                continue
            }
            const raw: unknown = JSON.parse(readFileSync(candidate, 'utf8'))
            return raw as T
        } catch {
            continue
        }
    }
    return fallback
}
