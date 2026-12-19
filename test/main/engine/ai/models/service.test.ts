import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
    HF_DEFAULT_MIRROR,
    HF_OFFICIAL,
    configureMirror,
} from '../../../../../src/main/engine/data/net/mirror'
import {
    deleteModelFiles,
    downloadModelFile,
} from '../../../../../src/main/engine/ai/models/service.ts'

let workDir: string | undefined

afterEach(() => {
    configureMirror({ hfMirrorMode: 'mirror' })
    if (workDir) {
        rmSync(workDir, { recursive: true, force: true })
        workDir = undefined
    }
})

/**
 * 创建带模型清单的临时数据目录。
 *
 * @param content 模型文件内容，用于计算摘要与大小
 * @param source 可选下载地址与仓库信息
 * @returns 数据目录、摘要与目标文件路径
 */
function setup(
    content: Buffer,
    source: { url?: string; repo?: string; path?: string } = {},
): { dataDir: string; targetPath: string } {
    workDir = mkdtempSync(join(tmpdir(), 'picturex-model-service-'))
    const root = join(workDir, 'models', 'v2')
    mkdirSync(root, { recursive: true })
    const sha256 = createHash('sha256').update(content).digest('hex')
    const targetPath = join(root, 'clip.onnx')
    writeFileSync(
        join(root, 'manifest.json'),
        JSON.stringify({
            version: 2,
            models: [
                {
                    id: 'clip',
                    name: 'CLIP',
                    kind: 'zero-shot',
                    version: '1.0',
                    device: 'cpu',
                    files: [
                        {
                            id: 'onnx',
                            filename: 'clip.onnx',
                            size: content.length,
                            sha256,
                            url: source.url ?? 'https://example.com/clip.onnx',
                            ...(source.repo === undefined ? {} : { repo: source.repo }),
                            ...(source.path === undefined ? {} : { path: source.path }),
                        },
                    ],
                },
            ],
        }),
    )
    return { dataDir: workDir, targetPath }
}

/**
 * 构造总是返回指定内容的 fetch。
 *
 * @param content 响应字节
 * @returns fetch 实现
 */
function fetchOf(content: Buffer): typeof fetch {
    return (async () =>
        new Response(new Uint8Array(content), {
            status: 200,
            headers: { 'content-length': String(content.length) },
        })) as typeof fetch
}

/**
 * 读取 fetch 入参的地址。
 *
 * @param input fetch 入参
 * @returns 地址字符串
 */
function inputUrl(input: string | URL | Request): string {
    if (typeof input === 'string') {
        return input
    }
    return input instanceof URL ? input.href : input.url
}

/**
 * 构造网络失败异常。
 *
 * @param host 目标主机
 * @returns fetch failed 异常
 */
function networkFailure(host: string): TypeError {
    return new TypeError('fetch failed', {
        cause: Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), {
            code: 'ENOTFOUND',
            hostname: host,
            syscall: 'getaddrinfo',
        }),
    })
}

describe('模型服务', () => {
    it('下载后标记已安装，删除后取消安装', async () => {
        const content = Buffer.from('clip-model-bytes')
        const { dataDir, targetPath } = setup(content)
        const list = await downloadModelFile(dataDir, 'clip', 'onnx', fetchOf(content))
        expect(list.items.find((item) => item.id === 'clip')?.files[0]?.installed).toBe(true)
        expect(existsSync(targetPath)).toBe(true)

        const deleted = await deleteModelFiles(dataDir, 'clip')
        expect(deleted.items.find((item) => item.id === 'clip')?.files[0]?.installed).toBe(false)
        expect(existsSync(targetPath)).toBe(false)
    })

    it('模型或文件不存在时抛 NOT_FOUND', async () => {
        const { dataDir } = setup(Buffer.from('x'))
        await expect(downloadModelFile(dataDir, 'missing', 'onnx')).rejects.toMatchObject({
            code: 'NOT_FOUND',
        })
        await expect(downloadModelFile(dataDir, 'clip', 'missing')).rejects.toMatchObject({
            code: 'NOT_FOUND',
        })
        await expect(deleteModelFiles(dataDir, 'missing')).rejects.toMatchObject({
            code: 'NOT_FOUND',
        })
    })

    it('HTTP 失败转为 UNAVAILABLE', async () => {
        const { dataDir } = setup(Buffer.from('x'))
        await expect(
            downloadModelFile(
                dataDir,
                'clip',
                'onnx',
                (async () => new Response('no', { status: 500 })) as typeof fetch,
            ),
        ).rejects.toMatchObject({ code: 'UNAVAILABLE' })
    })

    it('网络失败时换另一侧基地址重试一次，并记录 WARN', async () => {
        const content = Buffer.from('fallback-bytes')
        const { dataDir, targetPath } = setup(content, {
            url: `${HF_DEFAULT_MIRROR}/Xenova/clip/resolve/main/clip.onnx`,
            repo: 'Xenova/clip',
            path: 'clip.onnx',
        })
        const calls: string[] = []
        const warns: string[] = []
        const fetchImpl = (async (input: string | URL | Request) => {
            const url = inputUrl(input)
            calls.push(url)
            if (!url.startsWith(HF_OFFICIAL)) {
                throw networkFailure('hf-mirror.com')
            }
            return new Response(content, {
                status: 200,
                headers: { 'content-length': String(content.length) },
            })
        }) as typeof fetch

        const list = await downloadModelFile(dataDir, 'clip', 'onnx', fetchImpl, {
            warn: (message) => warns.push(message),
        })

        expect(list.items.find((item) => item.id === 'clip')?.files[0]?.installed).toBe(true)
        expect(existsSync(targetPath)).toBe(true)
        expect(calls.some((url) => url.startsWith(HF_OFFICIAL))).toBe(true)
        expect(warns).toHaveLength(1)
    })

    it('两次都网络失败时抛 UNAVAILABLE，并带上两次原因', async () => {
        const content = Buffer.from('fallback-bytes')
        const { dataDir } = setup(content, {
            url: `${HF_DEFAULT_MIRROR}/Xenova/clip/resolve/main/clip.onnx`,
            repo: 'Xenova/clip',
            path: 'clip.onnx',
        })
        const fetchImpl = (async (input: string | URL | Request) => {
            throw networkFailure(new URL(inputUrl(input)).hostname)
        }) as typeof fetch

        const caught: unknown = await downloadModelFile(dataDir, 'clip', 'onnx', fetchImpl).catch(
            (error: unknown) => error,
        )
        expect(caught).toMatchObject({ code: 'UNAVAILABLE' })
        const message = caught instanceof Error ? caught.message : ''
        expect(message).toContain('ENOTFOUND hf-mirror.com')
        expect(message).toContain('备用源：')
        expect(message).toContain('ENOTFOUND huggingface.co')
    })
})
