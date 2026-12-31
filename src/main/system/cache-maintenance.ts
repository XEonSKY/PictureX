import { readdir, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'

/** 孤儿临时文件的最小保留时间：运行中的写入可能仍在追加，启动清理只处理明显陈旧的文件。 */
export const orphanCacheFileMaxAgeMs = 24 * 60 * 60 * 1000

/** 缓存清理结果。 */
export interface OrphanCleanupResult {
    /** 删除的孤儿文件数 */
    readonly removed: number
    /** 释放字节数 */
    readonly bytes: number
}

/**
 * 判断缓存文件名是否为崩溃/中断留下的临时产物。
 *
 * 只匹配派生缓存临时文件，不触碰 `*.cache.db`、WAL/SHM 或权威数据。
 *
 * @param name 文件名
 * @returns 可清理时为 true
 */
export function isOrphanCacheFileName(name: string): boolean {
    return (
        name.startsWith('.px-') ||
        /\.(?:tmp|part|new)$/i.test(name) ||
        /\.compact-\d+-\d+$/i.test(name) ||
        /\.new-\d+-\d+$/i.test(name)
    )
}

/**
 * 清理缓存目录下超过保留时间的孤儿临时文件。
 *
 * @param cacheRoot 派生缓存根（dataDir/cache）
 * @param options 时钟与最大保留时间，测试可注入
 * @returns 清理数量与字节
 */
export async function cleanupOrphanCacheFiles(
    cacheRoot: string,
    options: { readonly now?: number; readonly maxAgeMs?: number } = {},
): Promise<OrphanCleanupResult> {
    const now = options.now ?? Date.now()
    const maxAgeMs = options.maxAgeMs ?? orphanCacheFileMaxAgeMs
    let removed = 0
    let bytes = 0
    const visit = async (dir: string): Promise<void> => {
        let entries
        try {
            entries = await readdir(dir, { withFileTypes: true })
        } catch {
            return
        }
        for (const entry of entries) {
            const path = join(dir, entry.name)
            if (entry.isDirectory()) {
                await visit(path)
                continue
            }
            if (!entry.isFile() || !isOrphanCacheFileName(entry.name)) {
                continue
            }
            try {
                const info = await stat(path)
                if (now - info.mtimeMs < maxAgeMs) {
                    continue
                }
                await rm(path, { force: true })
                removed += 1
                bytes += info.size
            } catch {
                // 并发删除/占用时留待下次启动，不阻断其它文件清理。
            }
        }
    }
    await visit(cacheRoot)
    return { removed, bytes }
}
