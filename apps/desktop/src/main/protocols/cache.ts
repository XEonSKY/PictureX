import { extname, join } from 'node:path'
import { protocol } from 'electron'
import { verifyCacheUrl } from '@picturex/contracts/signing'
import {
    parseProfileCacheKey,
    profileImageMime,
    profilePackDirFor,
    readProfileImage,
} from '@picturex/plugin-pixiv/backend/profile-pack'
import { pixivCacheDir } from '@picturex/plugin-pixiv/backend/paths'
import { resolveInsideRoot } from '../lib/path-guard'
import { streamFileResponse } from './http'
import { mimeTypes } from './mime'

/**
 * 构造资料图片 pack 的响应头。
 *
 * 图片内容不可变，签名过期前可长期缓存；与单文件缓存共用同一套私有缓存策略。
 *
 * @returns 响应头
 */
function profileHeaders(): Record<string, string> {
    return {
        'content-type': 'image/webp',
        'cache-control': 'private, max-age=86400',
    }
}

/**
 * 注册 pxcache:// 缓存文件协议。
 *
 * 允许访问引擎数据目录下 cache/remote 的单层文件、cache/pixiv/&lt;分区&gt; 下的单层文件，
 * 以及 cache/pixiv/profile 里 pack 内的头像/封面条目；全部先校验签名。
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
            const engineDataDir = resolveEngineDataDir()
            // 资料图片在 pack 里定长偏移读取，不经过文件系统路径；损坏 CRC 直接 404，
            // 渲染层据此回退远程地址，不能把半截字节当成图片。
            const profileTarget = parseProfileCacheKey(key)
            if (profileTarget) {
                const packDir = profilePackDirFor(engineDataDir, profileTarget.kind)
                const bytes = readProfileImage(packDir, profileTarget.kind, profileTarget.cacheKey)
                if (!bytes) {
                    return new Response('Not Found', { status: 404 })
                }
                return new Response(new Uint8Array(bytes), {
                    status: 200,
                    headers: { ...profileHeaders(), 'content-type': profileImageMime(bytes) },
                })
            }
            // 远端缓存单文件可达 32MB，流式响应并保留 Range 支持，避免主进程整块读入。
            // 两种键：单个文件名落在 cache/remote（旧远端缓存），带分区前缀的落在 cache/pixiv/<分区>。
            const partitioned = key.includes('/')
            const cacheRoot = partitioned
                ? pixivCacheDir(engineDataDir)
                : join(engineDataDir, 'cache', 'remote')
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
