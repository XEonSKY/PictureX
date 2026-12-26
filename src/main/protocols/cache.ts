import { extname, join } from 'node:path'
import { protocol } from 'electron'
import { verifyCacheUrl } from '../../renderer/contracts/signing'
import {
    parseProfileCacheKey,
    profileImageMime,
    readProfileImage,
} from '../domain/pixiv/profile-pack'
import { pixivCacheDir } from '../domain/pixiv/paths'
import { readVideoPackEntry } from '../data/media/video/cache'
import { resolveInsideRoot } from '../data/util'
import { protocolErrorResponse, streamFileResponse } from './http'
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

/** 缓存图片的两种落点：单文件直接给路径，资料 pack 里的条目给字节。 */
export type CachedImageSource =
    | { readonly path: string; readonly bytes?: undefined }
    | { readonly path?: undefined; readonly bytes: Buffer }

/**
 * 解析 pxcache:// 地址对应的图片。
 *
 * 与协议处理器共用同一份签名校验与路径守卫：单文件返回真实路径（调用方再读盘），
 * 资料 pack 里的头像/封面返回解码后的字节。主进程的剪贴板等能力据此拿到图片内容，
 * 不必再复制一套解析逻辑。
 *
 * @param engineDataDir 引擎数据目录
 * @param mediaSecret 缓存 URL 签名密钥
 * @param url 带签名的 pxcache:// 地址
 * @returns 图片来源；签名非法、越界或文件不存在时返回 null
 */
export async function resolveCachedImage(
    engineDataDir: string,
    mediaSecret: string,
    url: string,
): Promise<CachedImageSource | null> {
    const key = verifyCacheUrl(mediaSecret, url)
    if (!key) {
        return null
    }
    const videoMatch = /^video\/(frame|sprite)\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(key)
    if (videoMatch) {
        const kind = videoMatch[1] === 'frame' ? 'frame' : 'sprite'
        const bytes = await readVideoPackEntry(
            engineDataDir,
            kind,
            videoMatch[2] ?? '',
            `${videoMatch[3] ?? ''}:${videoMatch[4] ?? ''}`,
        )
        return bytes ? { bytes } : null
    }
    const profileTarget = parseProfileCacheKey(key)
    if (profileTarget) {
        const bytes = await readProfileImage(
            engineDataDir,
            profileTarget.kind,
            profileTarget.cacheKey,
        )
        return bytes ? { bytes } : null
    }
    const partitioned = key.includes('/')
    const cacheRoot = partitioned
        ? pixivCacheDir(engineDataDir)
        : join(engineDataDir, 'cache', 'remote')
    const realPath = await resolveInsideRoot(cacheRoot, join(cacheRoot, key))
    return realPath ? { path: realPath } : null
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
        if (!verifyCacheUrl(mediaSecret, request.url)) {
            return new Response('Forbidden', { status: 403 })
        }
        try {
            const source = await resolveCachedImage(
                resolveEngineDataDir(),
                mediaSecret,
                request.url,
            )
            if (!source) {
                return new Response('Not Found', { status: 404 })
            }
            // 资料图片在 pack 里定长偏移读取，不经过文件系统路径；损坏 CRC 直接 404，
            // 渲染层据此回退远程地址，不能把半截字节当成图片。
            if (source.bytes) {
                return new Response(new Uint8Array(source.bytes), {
                    status: 200,
                    headers: {
                        ...profileHeaders(),
                        'content-type': profileImageMime(source.bytes),
                    },
                })
            }
            // 远端缓存单文件可达 32MB，流式响应并保留 Range 支持，避免主进程整块读入。
            return await streamFileResponse(
                source.path,
                mimeTypes[extname(source.path).toLowerCase()] ?? 'application/octet-stream',
                request,
                'private, max-age=86400',
            )
        } catch (error) {
            return protocolErrorResponse(error, { protocol: 'pxcache', url: request.url })
        }
    })
}
