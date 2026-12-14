import type { FsEntries } from '@picturex/contracts'
import { listDirectoryRoute } from '@picturex/contracts'
import { createRequest, requestData } from './core'

/**
 * 列出目录内容。
 *
 * @param path 目录路径
 * @returns 目录条目
 */
export function listDirectory(path: string): Promise<FsEntries> {
    return requestData<FsEntries>(
        createRequest('POST', listDirectoryRoute.path, { body: { path } }),
    )
}
