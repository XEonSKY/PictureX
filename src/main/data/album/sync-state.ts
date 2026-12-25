import { mkdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import {
    albumIndexJsonPath,
    createAlbumIndexJson,
    readAlbumIndexJson,
    updateAlbumIndexJson,
    writeAlbumIndexJson,
} from './index-json'
import { nowSeconds, toUnixSeconds } from '../util/time'

/** 序号状态。 */
export interface SequenceState {
    /** 下一个可分配序号 */
    readonly next: number
    /** 块大小 */
    readonly blockSize: number
    /** 更新时间（Unix 秒） */
    readonly updatedAt: number
}

/**
 * 判断相册清单是否存在。
 *
 * 只在文件确实不存在（ENOENT）时返回 false；权限、IO 等异常直接抛出，
 * 不能把读盘故障当成「没有清单」而重置序号。
 *
 * @param dataDir 相册数据目录
 * @returns 存在 index.json 或旧版 album.json 时为 true
 */
function hasAlbumManifest(dataDir: string): boolean {
    for (const path of [albumIndexJsonPath(dataDir), join(dataDir, 'album.json')]) {
        try {
            statSync(path)
            return true
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
                throw error
            }
        }
    }
    return false
}

/**
 * 读取序号状态。
 *
 * @param dataDir 相册数据目录
 * @returns 序号状态；未分配过时为默认值
 */
export function readSequenceState(dataDir: string): SequenceState {
    if (!hasAlbumManifest(dataDir)) {
        return { next: 1, blockSize: 256, updatedAt: nowSeconds() }
    }
    const index = readAlbumIndexJson(dataDir)
    return {
        next: index.sequence.next,
        blockSize: index.sequence.blockSize,
        updatedAt: index.sequence.updatedAt || index.updatedAt || nowSeconds(),
    }
}

/**
 * 写入序号状态（index.json 原子写）。
 *
 * @param dataDir 相册数据目录
 * @param state 序号状态
 * @returns 无
 */
export function writeSequenceState(dataDir: string, state: SequenceState): void {
    const apply = (current: ReturnType<typeof createAlbumIndexJson>) => ({
        ...current,
        sequence: {
            next: state.next,
            blockSize: state.blockSize,
            updatedAt: toUnixSeconds(state.updatedAt),
        },
        maxFileId: Math.max(current.maxFileId, state.next - 1),
    })
    if (hasAlbumManifest(dataDir)) {
        updateAlbumIndexJson(dataDir, apply)
        return
    }
    // 仅在无清单的测试/临时目录中落一份最小 index.json；已有清单的读写失败必须抛出。
    mkdirSync(dataDir, { recursive: true })
    const base = createAlbumIndexJson({ id: '000000000000', name: 'Album' })
    writeAlbumIndexJson(dataDir, apply(base))
}

/** 已合并日志段（历史字段，仅迁移时保留兼容）。 */
export interface SyncIncludedSegment {
    readonly device: string
    readonly file: string
    readonly sha256: string
}

/** 相册状态快照。 */
export interface AlbumState {
    readonly revision: number
    readonly snapshot: string | null
    readonly snapshotSha256: string | null
    readonly snapshotDevice: string | null
    readonly includedSegments: readonly SyncIncludedSegment[]
    readonly counts: { readonly assets: number; readonly tags: number; readonly pixivLinks: number }
    readonly maxAssetSeq: number
}

/**
 * 读取相册状态。
 *
 * @param dataDir 相册数据目录
 * @returns 状态
 */
export function readAlbumSyncState(dataDir: string): AlbumState {
    const index = readAlbumIndexJson(dataDir)
    return {
        revision: index.snapshot.revision || index.revision,
        snapshot: index.snapshot.file,
        snapshotSha256: index.snapshot.sha256,
        snapshotDevice: index.snapshot.device,
        includedSegments: index.includedSegments,
        counts: {
            assets: index.counts.files,
            tags: index.counts.tags,
            pixivLinks: 0,
        },
        maxAssetSeq: index.maxFileId,
    }
}

/**
 * 写入计数、最大文件 ID 与已合并段。
 *
 * @param dataDir 相册数据目录
 * @param state 待写入字段
 * @returns 无
 */
export function writeAlbumSyncMeta(
    dataDir: string,
    state: {
        readonly includedSegments: readonly SyncIncludedSegment[]
        readonly counts: { assets: number; tags: number; pixivLinks: number }
        readonly maxAssetSeq: number
    },
): void {
    updateAlbumIndexJson(dataDir, (current) => ({
        ...current,
        includedSegments: state.includedSegments.map((item) => ({ ...item })),
        counts: { files: state.counts.assets, tags: state.counts.tags },
        maxFileId: Math.max(current.maxFileId, state.maxAssetSeq),
    }))
}
