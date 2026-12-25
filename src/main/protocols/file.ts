import { realpath, stat } from 'node:fs/promises'
import { extname } from 'node:path'
import { protocol } from 'electron'
import {
    previewableImageExtensions,
    previewableVideoExtensions,
} from '../../renderer/contracts/media-capabilities'
import { verifyFileUrl } from '../../renderer/contracts/signing'
import { mediaCorsHeaders, protocolErrorResponse, streamFileResponse } from './http'
import { heicPreviewJpeg, needsHeicPreview } from './heic-preview'
import { mimeTypes } from './mime'

/** 允许通过 pxfile:// 预览的扩展名；与查看器共用同一份能力表。 */
const allowedExtensions = new Set(
    [...previewableImageExtensions, ...previewableVideoExtensions].map((ext) => `.${ext}`),
)

/**
 * 注册 pxfile:// 本地文件预览协议。
 *
 * 只接受由主进程签发的地址，且限制为图片/视频扩展名，避免渲染层读取任意文件。
 *
 * @param mediaSecret 文件 URL 签名密钥
 * @returns 无
 */
export function registerFileProtocol(mediaSecret: string): void {
    protocol.handle('pxfile', async (request) => {
        const filePath = verifyFileUrl(mediaSecret, request.url)
        if (!filePath) {
            return new Response('Forbidden', { status: 403 })
        }
        const extension = extname(filePath).toLowerCase()
        if (!allowedExtensions.has(extension)) {
            return new Response('Forbidden', { status: 403 })
        }
        try {
            const realPath = await realpath(filePath)
            if (extname(realPath).toLowerCase() !== extension) {
                return new Response('Forbidden', { status: 403 })
            }
            const info = await stat(realPath)
            if (!info.isFile()) {
                return new Response('Not Found', { status: 404 })
            }
            const mime = mimeTypes[extension] ?? 'application/octet-stream'
            // Chromium 解不了 HEIC/HEIF：外部文件同样先转成 JPEG 再上屏。
            if (needsHeicPreview(mime, realPath)) {
                const preview = await heicPreviewJpeg(realPath)
                if (!preview) {
                    return new Response('Not Found', { status: 404 })
                }
                return new Response(new Uint8Array(preview), {
                    headers: {
                        'Content-Type': 'image/jpeg',
                        'Cache-Control': 'private, max-age=3600',
                        ...mediaCorsHeaders(request),
                    },
                })
            }
            return await streamFileResponse(realPath, mime, request, 'private, max-age=600')
        } catch (error) {
            return protocolErrorResponse(error, { protocol: 'pxfile', url: request.url })
        }
    })
}
