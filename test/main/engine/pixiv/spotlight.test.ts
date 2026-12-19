/**
 * 官方特辑文章：域校验、HTML 白名单解析、空内容错误与路由接线。
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppError } from '../../../../src/renderer/contracts'
import {
    assertSpotlightArticleUrl,
    fetchSpotlightArticle,
    parseSpotlightArticleHtml,
} from '../../../../src/main/engine/pixiv/spotlight.ts'
import { PixivClient } from '../../../../src/main/engine/pixiv/client.ts'
import { savePixivCredentials } from '../../../../src/main/engine/pixiv/credentials.ts'
import { createEngine, type Engine } from '../../../helpers/pixiv-engine.ts'

/** 合法的特辑文章地址。 */
const ARTICLE_URL = 'https://www.pixiv.net/spotlight/1234'

/** 一段包含白名单与危险标签的样例 HTML。 */
const SAMPLE_HTML = `<!doctype html>
<html>
    <head>
        <title>夏日特辑 | pixiv</title>
    </head>
    <body>
        <nav><a href="/">导航不应进入正文</a></nav>
        <article>
            <h1>夏日特辑</h1>
            <p>第一段 <strong>正文</strong>，含 &amp; 实体。</p>
            <script>window.__evil = 'script 内容'</script>
            <style>.evil { color: red; }</style>
            <iframe src="https://example.com/embed"></iframe>
            <p>第二段。</p>
            <img src="https://i.pximg.net/img/cover.jpg" alt="封面" width="800" height="450" />
            <img data-src="/img/relative.png" alt="相对图" />
            <img src="https://evil.example.com/a.png" alt="外域图" />
            <a href="/spotlight/5678">相关特辑</a>
        </article>
    </body>
</html>`

let dataDir: string | undefined
let engine: Engine | undefined

afterEach(() => {
    vi.restoreAllMocks()
    engine?.close()
    engine = undefined
    if (dataDir && existsSync(dataDir)) {
        rmSync(dataDir, { recursive: true, force: true })
    }
    dataDir = undefined
})

describe('特辑文章地址校验', () => {
    it('只接受 https 且主机严格为 www.pixiv.net 的特辑路径', () => {
        expect(assertSpotlightArticleUrl(ARTICLE_URL)).toBe(ARTICLE_URL)
        expect(
            assertSpotlightArticleUrl('https://www.pixiv.net/spotlight/1234?lang=zh#section'),
        ).toBe('https://www.pixiv.net/spotlight/1234?lang=zh')

        const rejected = [
            'https://evil.example.com/spotlight/1234',
            'https://www.pixiv.net.evil.example.com/spotlight/1234',
            'http://www.pixiv.net/spotlight/1234',
            'https://www.pixiv.net/illust/1234',
            'https://www.pixiv.net/spotlight',
            '',
        ]
        for (const url of rejected) {
            expect(() => assertSpotlightArticleUrl(url), url).toThrow(AppError)
            try {
                assertSpotlightArticleUrl(url)
            } catch (error) {
                expect((error as AppError).code).toBe('BAD_REQUEST')
            }
        }
    })
})

describe('特辑文章 HTML 解析', () => {
    it('保留标题、段落、图片与链接，剥离 script/style/iframe 与外域图片', () => {
        const article = parseSpotlightArticleHtml(SAMPLE_HTML, ARTICLE_URL)
        expect(article.title).toBe('夏日特辑')
        expect(article.blocks.map((block) => block.type)).toEqual([
            'heading',
            'paragraph',
            'paragraph',
            'image',
            'image',
            'link',
        ])
        expect(article.blocks[0]).toMatchObject({ type: 'heading', text: '夏日特辑', level: 1 })
        const paragraph = article.blocks[1]
        expect(paragraph).toMatchObject({ type: 'paragraph' })
        expect(paragraph?.type === 'paragraph' ? paragraph.text : '').toContain('正文')
        const firstImage = article.blocks[3]
        expect(firstImage).toMatchObject({
            type: 'image',
            url: 'https://i.pximg.net/img/cover.jpg',
            alt: '封面',
            width: 800,
            height: 450,
        })
        const secondImage = article.blocks[4]
        expect(secondImage).toMatchObject({
            type: 'image',
            url: 'https://www.pixiv.net/img/relative.png',
        })
        expect(article.blocks[5]).toMatchObject({
            type: 'link',
            url: 'https://www.pixiv.net/spotlight/5678',
        })
        const serialized = JSON.stringify(article)
        expect(serialized).not.toContain('script 内容')
        expect(serialized).not.toContain('导航不应进入正文')
        expect(serialized).not.toContain('evil.example.com')
    })

    it('表单控件等空元素不会吞掉后续正文', () => {
        const article = parseSpotlightArticleHtml(
            '<article><input type="text"><p>正文还在</p></article>',
            ARTICLE_URL,
        )
        expect(article.blocks).toEqual([{ type: 'paragraph', text: '正文还在' }])
    })

    it('空文档解析结果没有正文块', () => {
        const article = parseSpotlightArticleHtml('<html><body></body></html>', ARTICLE_URL)
        expect(article.blocks).toHaveLength(0)
    })
})

describe('特辑文章抓取', () => {
    it('空内容转成明确错误码', async () => {
        await expect(
            fetchSpotlightArticle(
                { fetchArticleHtml: async () => '<html><body><script>x()</script></body></html>' },
                ARTICLE_URL,
            ),
        ).rejects.toMatchObject({ code: 'UNAVAILABLE' })
    })

    it('网络失败不抛未处理异常', async () => {
        await expect(
            fetchSpotlightArticle(
                {
                    fetchArticleHtml: async () => {
                        throw new Error('boom')
                    },
                },
                ARTICLE_URL,
            ),
        ).rejects.toMatchObject({ code: 'UNAVAILABLE' })
    })

    it('外域地址在抓取前就被拒绝', async () => {
        const source = { fetchArticleHtml: vi.fn(async () => SAMPLE_HTML) }
        await expect(
            fetchSpotlightArticle(source, 'https://evil.example.com/spotlight/1'),
        ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
        expect(source.fetchArticleHtml).not.toHaveBeenCalled()
    })
})

describe('特辑文章路由', () => {
    it('解析成功返回内容块，外域地址返回 BAD_REQUEST', async () => {
        dataDir = mkdtempSync(join(tmpdir(), 'picturex-pixiv-spotlight-'))
        engine = await createEngine({
            dataDir,
            seedSample: false,
            logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
        })
        savePixivCredentials(dataDir, {
            refreshToken: 'refresh-token',
            accessToken: 'access-token',
            accessTokenExpiresAt: Date.now() + 3600_000,
            lastSyncAt: null,
            userId: '42',
        })
        vi.spyOn(PixivClient.prototype, 'fetchArticleHtml').mockResolvedValue(SAMPLE_HTML)

        const path = '/pixiv/spotlight/article?url=' + encodeURIComponent(ARTICLE_URL)
        const response = await engine.handle({
            id: 'r',
            method: 'GET',
            path,
            params: {},
            query: {},
            body: undefined,
        })
        expect(response.ok).toBe(true)
        if (response.ok) {
            const data = response.data as { title: string; blocks: { type: string }[] }
            expect(data.title).toBe('夏日特辑')
            expect(data.blocks.length).toBeGreaterThan(0)
        }

        const rejected = await engine.handle({
            id: 'r2',
            method: 'GET',
            path:
                '/pixiv/spotlight/article?url=' + encodeURIComponent('https://evil.example.com/x'),
            params: {},
            query: {},
            body: undefined,
        })
        expect(rejected.ok).toBe(false)
        if (!rejected.ok) {
            expect(rejected.error.code).toBe('BAD_REQUEST')
        }
    })
})
