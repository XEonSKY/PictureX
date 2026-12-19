/**
 * 视频派生缓存的按 mtime 回收。
 *
 * 抽帧缓存（`cache/video-frame`）与转码缓存（`cache/video-transcode`）都是
 * 可重建的派生数据：抽帧可以用 ffmpeg 重跑，转码命中指纹后可以重做。
 * 这里按「超龄删除 + 超量按最旧优先删除」两类规则清理，防止长会话里
 * 视频预览帧和转码产物无限膨胀。回收在引擎启动后台执行，失败不影响启动。
 */
import { readdir, stat, rm, mkdir } from 'node:fs/promises'
import { join } from 'node:path'

/** 三个派生缓存目录名（抽帧、转码、时间轴雪碧图）。 */
const cacheDirs = ['video-frame', 'video-transcode', 'video-sprite'] as const

/** 文件保留天数：超过即删除，无论容量。 */
const maxAgeMs = 30 * 24 * 60 * 60 * 1000

/** 目录容量上限：超过后从最旧文件开始删。 */
const maxBytesPerDir = 1024 * 1024 * 1024

/** 单次回收的目录统计。 */
export interface VideoCacheReclaimResult {
    /** 删除的文件数 */
    readonly deleted: number
    /** 回收的字节数 */
    readonly bytes: number
}

/** 扫描到的缓存文件。 */
interface CacheFile {
    /** 绝对路径 */
    readonly path: string
    /** 文件大小 */
    readonly size: number
    /** 最后修改时间 */
    readonly mtimeMs: number
}

/**
 * 递归收集目录下的普通文件。
 *
 * @param dir 目录
 * @returns 文件列表；目录不存在时为空
 */
async function collectFiles(dir: string): Promise<CacheFile[]> {
    let entries
    try {
        entries = await readdir(dir, { withFileTypes: true })
    } catch {
        return []
    }
    const files: CacheFile[] = []
    for (const entry of entries) {
        const path = join(dir, entry.name)
        if (entry.isDirectory()) {
            files.push(...(await collectFiles(path)))
            continue
        }
        if (!entry.isFile()) {
            continue
        }
        try {
            const info = await stat(path)
            files.push({ path, size: info.size, mtimeMs: info.mtimeMs })
        } catch {
            // 竞态删除：跳过。
        }
    }
    return files
}

/**
 * 回收单个缓存目录。
 *
 * @param dir 缓存目录（不存在时会先创建，保持目录可见便于诊断）
 * @param now 当前时间
 * @returns 删除的文件数与字节数
 */
async function reclaimDir(dir: string, now: number): Promise<VideoCacheReclaimResult> {
    await mkdir(dir, { recursive: true })
    const files = await collectFiles(dir)
    const cutoff = now - maxAgeMs
    // 先删超龄文件，再按 mtime 从旧到新删到容量以内。
    const expired: CacheFile[] = []
    const keep: CacheFile[] = []
    for (const file of files) {
        if (file.mtimeMs < cutoff) {
            expired.push(file)
        } else {
            keep.push(file)
        }
    }
    let total = keep.reduce((sum, file) => sum + file.size, 0)
    const overQuota: CacheFile[] = []
    if (total > maxBytesPerDir) {
        const sorted = [...keep].sort((left, right) => left.mtimeMs - right.mtimeMs)
        for (const file of sorted) {
            if (total <= maxBytesPerDir) {
                break
            }
            overQuota.push(file)
            total -= file.size
        }
    }
    let deleted = 0
    let bytes = 0
    for (const file of [...expired, ...overQuota]) {
        try {
            await rm(file.path, { force: true })
            deleted += 1
            bytes += file.size
        } catch {
            // 竞态或占用：下轮回收再处理。
        }
    }
    return { deleted, bytes }
}

/**
 * 回收全部视频派生缓存。
 *
 * @param dataDir 数据目录
 * @param now 当前时间，便于测试
 * @returns 各目录的回收统计
 */
export async function reclaimVideoCaches(
    dataDir: string,
    now: number = Date.now(),
): Promise<Record<(typeof cacheDirs)[number], VideoCacheReclaimResult>> {
    const result = {} as Record<(typeof cacheDirs)[number], VideoCacheReclaimResult>
    for (const dir of cacheDirs) {
        result[dir] = await reclaimDir(join(dataDir, 'cache', dir), now)
    }
    return result
}
