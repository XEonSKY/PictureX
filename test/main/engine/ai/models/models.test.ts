import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { downloadModel } from '../../../../../src/main/engine/ai/models/download.ts'
import {
    hashModelFile,
    parseModelManifest,
    resolveModelFilePath,
    verifyModelFile,
} from '../../../../../src/main/engine/ai/models/manifest.ts'

let workDir: string | undefined

afterEach(() => {
    if (workDir) {
        rmSync(workDir, { recursive: true, force: true })
        workDir = undefined
    }
})

/**
 * 计算文本 SHA-256。
 *
 * @param text 文本
 * @returns 摘要
 */
async function sha256Of(text: string): Promise<string> {
    workDir = mkdtempSync(join(tmpdir(), 'picturex-model-'))
    const path = join(workDir, 'hash.txt')
    writeFileSync(path, text)
    return hashModelFile(path)
}

describe('模型清单', () => {
    it('解析合法清单并拒绝非法结构', () => {
        const manifest = parseModelManifest({
            version: 2,
            models: [
                {
                    id: 'clip',
                    name: 'CLIP',
                    kind: 'zero-shot',
                    version: '1.0',
                    device: 'gpu',
                    files: [
                        {
                            id: 'onnx',
                            filename: 'clip.onnx',
                            size: 10,
                            sha256: 'a'.repeat(64),
                            url: 'https://x',
                        },
                    ],
                },
            ],
        })
        expect(manifest.models[0]?.files[0]?.filename).toBe('clip.onnx')
        expect(() => parseModelManifest({ version: 1 })).toThrow(TypeError)
        expect(() => parseModelManifest(null)).toThrow(TypeError)
    })

    it('拒绝越界的文件名与非法下载地址', () => {
        /**
         * 构造只含一个文件的清单。
         *
         * @param overrides 文件字段覆盖项
         * @returns 清单输入
         */
        const manifestWith = (overrides: Record<string, unknown>): unknown => ({
            version: 2,
            models: [
                {
                    id: 'clip',
                    name: 'CLIP',
                    kind: 'zero-shot',
                    version: '1',
                    device: 'auto',
                    files: [
                        {
                            id: 'onnx',
                            filename: 'clip.onnx',
                            size: 10,
                            sha256: '',
                            url: 'https://example.com/clip.onnx',
                            ...overrides,
                        },
                    ],
                },
            ],
        })

        expect(() => parseModelManifest(manifestWith({ filename: '../evil.onnx' }))).toThrow(
            TypeError,
        )
        expect(() => parseModelManifest(manifestWith({ filename: '/etc/passwd' }))).toThrow(
            TypeError,
        )
        expect(() => parseModelManifest(manifestWith({ filename: 'clip\\evil.onnx' }))).toThrow(
            TypeError,
        )
        expect(() => parseModelManifest(manifestWith({ url: 'http://evil.example/x' }))).toThrow(
            TypeError,
        )
        expect(() => parseModelManifest(manifestWith({ url: 'file:///tmp/x' }))).toThrow(TypeError)
        expect(() => parseModelManifest(manifestWith({ sha256: 'zz' }))).toThrow(TypeError)
        // 两段式文件名（模型目录/文件）是内置清单的写法，必须继续合法。
        expect(
            parseModelManifest(manifestWith({ filename: 'clip-zero-shot/onnx/model.onnx' }))
                .models[0]?.files[0]?.filename,
        ).toBe('clip-zero-shot/onnx/model.onnx')
    })

    it('解析出的路径始终落在模型根内', () => {
        const root = join(tmpdir(), 'picturex-model-root', 'v2')
        expect(resolveModelFilePath(root, 'clip/model.onnx')).toBe(join(root, 'clip', 'model.onnx'))
        expect(() => resolveModelFilePath(root, '../outside.onnx')).toThrow(TypeError)
        expect(() => resolveModelFilePath(root, 'clip/../../outside.onnx')).toThrow(TypeError)
    })

    it('校验文件大小与摘要', async () => {
        const content = 'model-bytes'
        const sha256 = await sha256Of(content)
        const path = join(workDir as string, 'hash.txt')
        expect(await verifyModelFile(path, sha256)).toBe(true)
        expect(await verifyModelFile(path, sha256, 1)).toBe(false)
        expect(await verifyModelFile(path, 'b'.repeat(64))).toBe(false)
        expect(await verifyModelFile(join(workDir as string, 'missing'), sha256)).toBe(false)
    })
})

describe('模型下载', () => {
    it('下载并校验 SHA-256', async () => {
        workDir = mkdtempSync(join(tmpdir(), 'picturex-model-'))
        const content = Buffer.from('downloaded-model')
        const sha256 = await (async () => {
            const path = join(workDir as string, 'hash.txt')
            writeFileSync(path, content)
            return hashModelFile(path)
        })()
        const progress: number[] = []
        const result = await downloadModel({
            url: 'https://example.com/model',
            targetPath: join(workDir, 'model.bin'),
            expectedSha256: sha256,
            expectedSize: content.length,
            onProgress: (received) => progress.push(received),
            fetchImpl: (async () =>
                new Response(content, {
                    status: 200,
                    headers: { 'content-length': String(content.length) },
                })) as typeof fetch,
        })

        expect(result.sha256).toBe(sha256)
        expect(result.resumed).toBe(false)
        expect(progress.at(-1)).toBe(content.length)
    })

    it('校验失败时删除产物', async () => {
        workDir = mkdtempSync(join(tmpdir(), 'picturex-model-'))
        const target = join(workDir, 'model.bin')
        await expect(
            downloadModel({
                url: 'https://example.com/model',
                targetPath: target,
                expectedSha256: 'c'.repeat(64),
                fetchImpl: (async () =>
                    new Response(Buffer.from('x'), { status: 200 })) as typeof fetch,
            }),
        ).rejects.toThrow('SHA-256')
        expect(await verifyModelFile(target, 'c'.repeat(64))).toBe(false)
    })

    it('HTTP 失败时抛出', async () => {
        workDir = mkdtempSync(join(tmpdir(), 'picturex-model-'))
        await expect(
            downloadModel({
                url: 'https://example.com/model',
                targetPath: join(workDir, 'model.bin'),
                fetchImpl: (async () => new Response('no', { status: 500 })) as typeof fetch,
            }),
        ).rejects.toThrow('HTTP 500')
    })
})
