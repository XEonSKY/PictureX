import { writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
    createTaggerChain,
    ExternalTagger,
    mergePredictions,
    StaticTagger,
} from '../../../../../src/main/engine/ai/taggers/index.ts'

let workDir: string | undefined

afterEach(() => {
    if (workDir) {
        rmSync(workDir, { recursive: true, force: true })
        workDir = undefined
    }
})

/**
 * 创建临时图片文件。
 *
 * @returns 文件路径
 */
function createImage(): string {
    workDir = mkdtempSync(join(tmpdir(), 'picturex-tagger-'))
    const path = join(workDir, 'a.png')
    writeFileSync(path, Buffer.from('image'))
    return path
}

describe('打标器', () => {
    it('链式回退并在首个可用打标器成功时返回', async () => {
        const path = createImage()
        const disabled = new StaticTagger('local', 'zero-shot', [{ name: 'x', score: 1 }], false)
        const fallback = new StaticTagger('backup', 'generative', [{ name: '风景', score: 0.9 }])
        const chain = createTaggerChain([disabled, fallback])

        const predictions = await chain.tag({ path })
        expect(predictions).toEqual([{ name: '风景', score: 0.9 }])
    })

    it('外部打标失败时回退到下一个', async () => {
        const path = createImage()
        const external = new ExternalTagger({
            id: 'external',
            endpoint: 'https://tagger.example',
            enabled: true,
            fetchImpl: (async () => new Response('boom', { status: 500 })) as typeof fetch,
        })
        const fallback = new StaticTagger('backup', 'zero-shot', [{ name: '海边', score: 0.5 }])
        const chain = createTaggerChain([external, fallback], ['external'])

        expect(await chain.tag({ path })).toEqual([{ name: '海边', score: 0.5 }])
    })

    it('外部打标解析响应并合并同名标签', async () => {
        const path = createImage()
        const external = new ExternalTagger({
            id: 'external',
            endpoint: 'https://tagger.example',
            enabled: true,
            fetchImpl: (async () =>
                new Response(
                    JSON.stringify({
                        tags: [
                            { name: 'Sky', score: 0.4 },
                            { name: 'sky', score: 0.8, display_name: '天空' },
                        ],
                    }),
                    { status: 200, headers: { 'content-type': 'application/json' } },
                )) as typeof fetch,
        })

        const predictions = await external.tag({ path })
        expect(predictions).toHaveLength(2)
        expect(mergePredictions(predictions)).toEqual([
            { name: 'sky', score: 0.8, displayName: '天空' },
        ])
    })

    it('默认不启用外部打标，原图不会上传', async () => {
        const path = createImage()
        let called = false
        const external = new ExternalTagger({
            id: 'external',
            endpoint: 'https://tagger.example',
            fetchImpl: (async () => {
                called = true
                return new Response('{}', { status: 200 })
            }) as typeof fetch,
        })

        expect(external.available()).toBe(false)
        await expect(external.tag({ path })).rejects.toThrow('外部打标未启用')
        expect(called).toBe(false)
    })

    it('外部打标拒绝超过体积上限的图片', async () => {
        const path = createImage()
        const external = new ExternalTagger({
            id: 'external',
            endpoint: 'https://tagger.example',
            enabled: true,
            maxBytes: 2,
            fetchImpl: (async () => new Response('{}', { status: 200 })) as typeof fetch,
        })

        await expect(external.tag({ path })).rejects.toThrow('超过外部打标上限')
    })

    it('全部不可用时抛出', async () => {
        const path = createImage()
        const chain = createTaggerChain([
            new StaticTagger('a', 'zero-shot', [], false),
            new StaticTagger('b', 'generative', [], false),
        ])
        await expect(chain.tag({ path })).rejects.toThrow('没有可用的打标器')
    })
})
