import { extname, join } from 'node:path'
import { protocol } from 'electron'
import { verifyCacheUrl } from '@picturex/contracts/signing'
import { resolveInsideRoot } from '../lib/path-guard'
import { streamFileResponse } from './http'
import { mimeTypes } from './mime'

/**
 * 注册 pxcache:// 缓存文件协议。
 *
 * 仅允许访问引擎数据目录下 cache/remote 的单层文件，或 cache/pixiv/<分区> 下的单层文件，
 * 并以流式响应支持 Range。
 *
 * @param mediaSecret 缓存 URL 签名密钥
 * @param resolveEngineDataDir 解析引擎数据目录
 * @returns 无
 */
export function registerCacheProtocol(
    mediaSecret: string,
    resolveEngineDataDir: () => string,
): void {
    protocol.handle('pxcache', async (request) => {
        const key = verifyCacheUrl(mediaSecret, request.url)
        if (!key) {
            return new Response('Forbidden', { status: 403 })
        }
        try {
            // 远端缓存单文件可达 32MB，流式响应并保留 Range 支持，避免主进程整块读入。
            // 两种键：单个文件名落在 cache/remote（旧远端缓存），带分区前缀的落在 cache/pixiv/<分区>。
            const partitioned = key.includes('/')
            const cacheRoot = partitioned
                ? join(resolveEngineDataDir(), 'cache', 'pixiv')
                : join(resolveEngineDataDir(), 'cache', 'remote')
            const filePath = join(cacheRoot, key)
            const realPath = await resolveInsideRoot(cacheRoot, filePath)
            if (!realPath) {
                return new Response('Forbidden', { status: 403 })
            }
            return await streamFileResponse(
                realPath,
                mimeTypes[extname(key).toLowerCase()] ?? 'application/octet-stream',
                request,
                'private, max-age=86400',
            )
        } catch {
            return new Response('Not Found', { status: 404 })
        }
    })
}
