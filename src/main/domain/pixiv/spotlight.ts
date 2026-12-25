import {
    AppError,
    type PixivSpotlightArticle,
    type PixivSpotlightBlock,
} from '../../../renderer/contracts'

/**
 * 官方特辑文章：只抓取 pixiv.net 域内文章并在服务端解析成结构化内容块。
 *
 * 渲染层不直接请求网页，也不解析 HTML；这里统一做域校验、标签白名单与长度上限，
 * 抓取失败或解析为空都转成明确错误码，交给前端回退系统浏览器。
 */

/** 允许抓取的特辑文章主机：严格只认 www.pixiv.net。 */
const ARTICLE_HOST = 'www.pixiv.net'

/** 特辑文章路径前缀：非特辑页一律拒绝。 */
const ARTICLE_PATH_PREFIX = '/spotlight/'

/** 单次抓取允许的 HTML 字符上限，避免超大响应占满内存。 */
export const MAX_SPOTLIGHT_HTML_CHARS = 4_000_000

/** 正文块总数上限。 */
const MAX_BLOCKS = 200

/** 单个段落文本上限。 */
const MAX_PARAGRAPH_CHARS = 2000

/** 单个标题与链接文本上限。 */
const MAX_HEADING_CHARS = 200

/** 文章标题上限。 */
const MAX_TITLE_CHARS = 200

/** 正文图片数量上限。 */
const MAX_IMAGES = 60

/** 允许作为文章图片的域名后缀。 */
const IMAGE_HOST_SUFFIXES = ['pximg.net', 'pixiv.net'] as const

/** 解析时需要整体丢弃的标签：脚本、样式、内嵌框架与交互控件。 */
const SKIP_TAGS = new Set([
    'script',
    'style',
    'iframe',
    'frame',
    'frameset',
    'noscript',
    'template',
    'svg',
    'canvas',
    'video',
    'audio',
    'object',
    'embed',
    'form',
    'button',
    'select',
    'textarea',
    'input',
    'nav',
    'footer',
    'aside',
])

/** 没有闭合标签的空元素。 */
const VOID_TAGS = new Set([
    'area',
    'base',
    'br',
    'col',
    'embed',
    'hr',
    'img',
    'input',
    'link',
    'meta',
    'param',
    'source',
    'track',
    'wbr',
])

/** 直接产出正文块的标签。 */
const BLOCK_TAGS = new Set([
    'p',
    'li',
    'blockquote',
    'pre',
    'figcaption',
    'h1',
    'h2',
    'h3',
    'h4',
    'h5',
    'h6',
    'img',
    'a',
])

/** 只保留文本、需要并入所在块的内联标签。 */
const INLINE_TAGS = new Set([
    'span',
    'strong',
    'b',
    'em',
    'i',
    'u',
    's',
    'small',
    'mark',
    'sub',
    'sup',
    'code',
    'kbd',
    'abbr',
    'time',
    'label',
    'cite',
    'q',
    'br',
])

/** 轻量 HTML 文本节点。 */
interface HtmlTextNode {
    /** 原始文本 */
    readonly text: string
}

/** 轻量 HTML 元素节点。 */
interface HtmlElementNode {
    /** 小写标签名；根节点为 #root */
    readonly tag: string
    /** 已归一化为小写的属性表 */
    readonly attrs: Record<string, string>
    /** 子节点 */
    readonly children: HtmlNode[]
}

/** 轻量 HTML 节点。 */
type HtmlNode = HtmlTextNode | HtmlElementNode

/** 标签匹配：注释、声明、结束标签与开始标签。 */
const TAG_PATTERN =
    /<!--[\s\S]*?-->|<![^>]*>|<\/([a-zA-Z][a-zA-Z0-9:-]*)\s*>|<([a-zA-Z][a-zA-Z0-9:-]*)((?:\s+(?:"[^"]*"|'[^']*'|[^>"'])*)?)\s*>/g

/** 属性匹配：名称与可选的带引号/裸值。 */
const ATTR_PATTERN = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*("[^"]*"|'[^']*'|[^\s"'=<>]+))?/g

/**
 * 校验并归一化特辑文章地址。
 *
 * 只允许 https 且主机严格等于 www.pixiv.net，路径必须以 /spotlight/ 开头；
 * 其它域、协议与路径一律按请求参数错误拒绝。
 *
 * @param raw 原始地址
 * @returns 去掉哈希后的绝对地址
 * @throws {AppError} 地址缺失、非法、协议或域名不在白名单内时抛出 BAD_REQUEST
 */
export function assertSpotlightArticleUrl(raw: string): string {
    const trimmed = raw.trim()
    let url: URL
    try {
        url = new URL(trimmed)
    } catch {
        throw new AppError('BAD_REQUEST', '只允许打开 pixiv.net 域内的特辑文章')
    }
    if (url.protocol !== 'https:' || url.hostname !== ARTICLE_HOST) {
        throw new AppError('BAD_REQUEST', '只允许打开 pixiv.net 域内的特辑文章')
    }
    if (!url.pathname.startsWith(ARTICLE_PATH_PREFIX)) {
        throw new AppError('BAD_REQUEST', '只允许打开 pixiv.net 域内的特辑文章')
    }
    url.hash = ''
    return url.toString()
}

/**
 * 判断节点是否为文本节点。
 *
 * @param node 节点
 * @returns 文本节点时为 true
 */
function isTextNode(node: HtmlNode): node is HtmlTextNode {
    return 'text' in node
}

/**
 * 解析开始标签的属性表。
 *
 * @param raw 标签属性原文
 * @returns 小写属性名到属性值的映射
 */
function parseAttributes(raw: string): Record<string, string> {
    const attrs: Record<string, string> = {}
    ATTR_PATTERN.lastIndex = 0
    for (const match of raw.matchAll(ATTR_PATTERN)) {
        const name = match[1]?.toLowerCase()
        if (name === undefined) {
            continue
        }
        const quoted = match[2]
        if (quoted === undefined) {
            attrs[name] = ''
            continue
        }
        attrs[name] =
            quoted.startsWith('"') || quoted.startsWith("'") ? quoted.slice(1, -1) : quoted
    }
    return attrs
}

/**
 * 把 HTML 解析成轻量节点树。
 *
 * 只保留结构：注释、声明与 script/style/iframe 等危险标签整体丢弃，
 * 未闭合标签按最近匹配关系自动收口，避免脏 HTML 让解析器崩溃。
 *
 * @param html 原始 HTML
 * @returns 根节点
 */
function buildHtmlTree(html: string): HtmlElementNode {
    const root: HtmlElementNode = { tag: '#root', attrs: {}, children: [] }
    const stack: HtmlElementNode[] = [root]
    let lastIndex = 0
    let skipTag: string | null = null
    let skipDepth = 0

    /**
     * 当前可挂载子节点的父元素。
     *
     * @returns 栈顶元素
     */
    const current = (): HtmlElementNode => stack[stack.length - 1] ?? root

    for (const match of html.matchAll(TAG_PATTERN)) {
        const index = match.index
        if (index === undefined) {
            continue
        }
        if (skipTag === null && index > lastIndex) {
            const text = html.slice(lastIndex, index)
            if (text.length > 0) {
                current().children.push({ text })
            }
        }
        lastIndex = index + match[0].length
        const closing = match[1]?.toLowerCase()
        const opening = match[2]?.toLowerCase()
        if (closing !== undefined) {
            if (skipTag !== null) {
                if (closing === skipTag) {
                    skipDepth -= 1
                    if (skipDepth <= 0) {
                        skipTag = null
                        skipDepth = 0
                    }
                }
                continue
            }
            for (let i = stack.length - 1; i > 0; i -= 1) {
                if (stack[i]?.tag === closing) {
                    stack.length = i
                    break
                }
            }
            continue
        }
        if (opening === undefined) {
            // 注释与文档声明不需要进入正文。
            continue
        }
        if (skipTag !== null) {
            if (opening === skipTag) {
                skipDepth += 1
            }
            continue
        }
        const rawAttrs = match[3] ?? ''
        const selfClosing = rawAttrs.trimEnd().endsWith('/')
        if (SKIP_TAGS.has(opening) && !selfClosing && !VOID_TAGS.has(opening)) {
            skipTag = opening
            skipDepth = 1
            continue
        }
        const element: HtmlElementNode = {
            tag: opening,
            attrs: parseAttributes(rawAttrs),
            children: [],
        }
        current().children.push(element)
        if (!selfClosing && !VOID_TAGS.has(opening)) {
            stack.push(element)
        }
    }

    if (skipTag === null && lastIndex < html.length) {
        const tail = html.slice(lastIndex)
        if (tail.length > 0) {
            root.children.push({ text: tail })
        }
    }
    return root
}

/**
 * 把 HTML 实体还原成字符。
 *
 * @param text 原始文本
 * @returns 还原后的文本
 */
function decodeEntities(text: string): string {
    return text
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;|&apos;/gi, "'")
        .replace(/&#(\d+);/g, (_, code: string) => {
            const value = Number.parseInt(code, 10)
            return Number.isInteger(value) && value > 0 && value <= 0x10ffff
                ? String.fromCodePoint(value)
                : ''
        })
        .replace(/&#x([0-9a-f]+);/gi, (_, code: string) => {
            const value = Number.parseInt(code, 16)
            return Number.isInteger(value) && value > 0 && value <= 0x10ffff
                ? String.fromCodePoint(value)
                : ''
        })
}

/**
 * 合并空白并解码实体。
 *
 * @param text 原始文本
 * @returns 单行文本
 */
function normalizeText(text: string): string {
    return decodeEntities(text).replace(/\s+/g, ' ').trim()
}

/**
 * 递归读取元素内的纯文本。
 *
 * @param node 元素节点
 * @returns 未归一化的文本
 */
function textOfElement(node: HtmlElementNode): string {
    let text = ''
    for (const child of node.children) {
        if (isTextNode(child)) {
            text += child.text
            continue
        }
        if (child.tag === 'br') {
            text += ' '
            continue
        }
        text += textOfElement(child)
    }
    return text
}

/**
 * 统计元素的文本长度，用于挑选正文容器。
 *
 * @param node 元素节点
 * @param cache 已算过的长度缓存
 * @returns 归一化后的文本长度
 */
function textLengthOf(node: HtmlElementNode, cache: Map<HtmlElementNode, number>): number {
    const cached = cache.get(node)
    if (cached !== undefined) {
        return cached
    }
    let length = 0
    for (const child of node.children) {
        length += isTextNode(child) ? child.text.trim().length : textLengthOf(child, cache)
    }
    cache.set(node, length)
    return length
}

/**
 * 深度优先查找第一个满足条件的元素。
 *
 * @param node 起始节点
 * @param predicate 判断条件
 * @returns 命中的元素；未命中时为 null
 */
function findFirstElement(
    node: HtmlElementNode,
    predicate: (candidate: HtmlElementNode) => boolean,
): HtmlElementNode | null {
    for (const child of node.children) {
        if (isTextNode(child)) {
            continue
        }
        if (predicate(child)) {
            return child
        }
        const nested = findFirstElement(child, predicate)
        if (nested !== null) {
            return nested
        }
    }
    return null
}

/**
 * 挑选正文容器。
 *
 * 优先 <article>，其次 <main>，再按 article/content/entry/body 的类名或 ID
 * 选文本最多的容器；都没有时退回整棵文档，避免误伤非标准页面。
 *
 * @param root 文档根节点
 * @returns 正文字根
 */
function findContentRoot(root: HtmlElementNode): HtmlElementNode {
    const article = findFirstElement(root, (node) => node.tag === 'article')
    if (article !== null) {
        return article
    }
    const main = findFirstElement(root, (node) => node.tag === 'main')
    if (main !== null) {
        return main
    }
    const cache = new Map<HtmlElementNode, number>()
    let best: HtmlElementNode | null = null
    let bestLength = 0
    /**
     * 遍历候选容器。
     *
     * @param node 当前节点
     * @returns 无
     */
    const walk = (node: HtmlElementNode): void => {
        for (const child of node.children) {
            if (isTextNode(child)) {
                continue
            }
            if (child.tag === 'div' || child.tag === 'section') {
                const marker =
                    String(child.attrs['class'] ?? '') + ' ' + String(child.attrs['id'] ?? '')
                if (/article|content|entry|body/i.test(marker)) {
                    const length = textLengthOf(child, cache)
                    if (length > bestLength) {
                        best = child
                        bestLength = length
                    }
                }
            }
            walk(child)
        }
    }
    walk(root)
    return bestLength >= 40 && best !== null ? best : root
}

/**
 * 读取文章标题。
 *
 * 依次尝试 og:title、页面 h1 与 <title>；<title> 去掉「| pixiv」这类站点后缀。
 *
 * @param root 文档根节点
 * @returns 标题；全部缺失时为空串
 */
function readTitle(root: HtmlElementNode): string {
    const meta = findFirstElement(
        root,
        (node) =>
            node.tag === 'meta' &&
            (node.attrs['property'] === 'og:title' || node.attrs['name'] === 'og:title') &&
            (node.attrs['content'] ?? '').trim().length > 0,
    )
    if (meta !== null) {
        return normalizeText(meta.attrs['content'] ?? '').slice(0, MAX_TITLE_CHARS)
    }
    const heading = findFirstElement(root, (node) => node.tag === 'h1')
    if (heading !== null) {
        const text = normalizeText(textOfElement(heading))
        if (text.length > 0) {
            return text.slice(0, MAX_TITLE_CHARS)
        }
    }
    const title = findFirstElement(root, (node) => node.tag === 'title')
    if (title !== null) {
        return normalizeText(textOfElement(title))
            .replace(/\s*[|｜-]\s*pixiv.*$/i, '')
            .slice(0, MAX_TITLE_CHARS)
    }
    return ''
}

/**
 * 把相对地址解析成绝对地址。
 *
 * @param raw 原始地址
 * @param baseUrl 文章地址，作为相对路径基准
 * @returns 绝对 URL；无法解析或协议不允许时为 null
 */
function resolveUrl(raw: string, baseUrl: string): URL | null {
    const trimmed = raw.trim()
    if (trimmed.length === 0 || trimmed.startsWith('data:') || trimmed.startsWith('javascript:')) {
        return null
    }
    try {
        return new URL(trimmed, baseUrl)
    } catch {
        return null
    }
}

/**
 * 把正文图片地址归一化为图片代理所需的原始 URL。
 *
 * 只接受 https 与 pximg.net/pixiv.net 域；协议相对或相对路径按文章地址补全，
 * 不改写任何 CDN 路径，代理层仍按原地址取图。
 *
 * @param raw 原始地址
 * @param baseUrl 文章地址
 * @returns 绝对图片地址；不在白名单内时为 null
 */
function resolveImageUrl(raw: string, baseUrl: string): string | null {
    const url = resolveUrl(raw, baseUrl)
    if (url === null || url.protocol !== 'https:') {
        return null
    }
    const host = url.hostname.toLowerCase()
    const allowed = IMAGE_HOST_SUFFIXES.some(
        (suffix) => host === suffix || host.endsWith('.' + suffix),
    )
    return allowed ? url.toString() : null
}

/**
 * 把正文链接归一化为可打开的 https 地址。
 *
 * @param raw 原始地址
 * @param baseUrl 文章地址
 * @returns 绝对链接地址；无法解析或协议不允许时为 null
 */
function resolveLinkUrl(raw: string, baseUrl: string): string | null {
    const url = resolveUrl(raw, baseUrl)
    if (url === null) {
        return null
    }
    if (url.protocol === 'http:') {
        url.protocol = 'https:'
    }
    return url.protocol === 'https:' ? url.toString() : null
}

/**
 * 从 img 节点读取候选地址。
 *
 * @param node img 元素
 * @returns 原始地址；缺失时为空串
 */
function imageSourceOf(node: HtmlElementNode): string {
    const direct = node.attrs['src'] ?? node.attrs['data-src'] ?? node.attrs['data-original']
    if (direct !== undefined && direct.trim().length > 0 && !direct.startsWith('data:')) {
        return direct
    }
    const srcset = node.attrs['srcset'] ?? node.attrs['data-srcset'] ?? ''
    const first = srcset.split(',').map((part) => part.trim().split(/\s+/)[0] ?? '')[0] ?? ''
    return first
}

/**
 * 读取正整数属性。
 *
 * @param raw 属性原文
 * @returns 正整数；非法时为 null
 */
function positiveInt(raw: string | undefined): number | null {
    if (raw === undefined) {
        return null
    }
    const value = Number.parseInt(raw, 10)
    return Number.isInteger(value) && value > 0 ? value : null
}

/** 正文块收集状态。 */
interface BlockState {
    /** 已产出的块 */
    readonly blocks: PixivSpotlightBlock[]
    /** 已产出的图片数 */
    images: number
}

/**
 * 追加段落块，合并重复段落并做长度上限保护。
 *
 * @param state 收集状态
 * @param text 原始文本
 * @returns 无
 */
function pushParagraph(state: BlockState, text: string): void {
    const normalized = normalizeText(text)
    if (normalized.length === 0 || state.blocks.length >= MAX_BLOCKS) {
        return
    }
    const previous = state.blocks[state.blocks.length - 1]
    if (previous !== undefined && previous.type === 'paragraph' && previous.text === normalized) {
        return
    }
    state.blocks.push({ type: 'paragraph', text: normalized.slice(0, MAX_PARAGRAPH_CHARS) })
}

/**
 * 追加标题块。
 *
 * @param state 收集状态
 * @param level 标题层级
 * @param text 标题文本
 * @returns 无
 */
function pushHeading(state: BlockState, level: number, text: string): void {
    const normalized = normalizeText(text)
    if (normalized.length === 0 || state.blocks.length >= MAX_BLOCKS) {
        return
    }
    state.blocks.push({
        type: 'heading',
        text: normalized.slice(0, MAX_HEADING_CHARS),
        level: Math.min(6, Math.max(1, level)),
    })
}

/**
 * 追加图片块。
 *
 * @param state 收集状态
 * @param node img 元素
 * @param baseUrl 文章地址
 * @returns 无
 */
function pushImage(state: BlockState, node: HtmlElementNode, baseUrl: string): void {
    if (state.images >= MAX_IMAGES || state.blocks.length >= MAX_BLOCKS) {
        return
    }
    const url = resolveImageUrl(imageSourceOf(node), baseUrl)
    if (url === null) {
        return
    }
    state.blocks.push({
        type: 'image',
        url,
        alt: normalizeText(node.attrs['alt'] ?? '').slice(0, MAX_HEADING_CHARS),
        width: positiveInt(node.attrs['width']),
        height: positiveInt(node.attrs['height']),
    })
    state.images += 1
}

/**
 * 追加链接块。
 *
 * @param state 收集状态
 * @param node a 元素
 * @param baseUrl 文章地址
 * @returns 无
 */
function pushLink(state: BlockState, node: HtmlElementNode, baseUrl: string): void {
    const text = normalizeText(textOfElement(node)).slice(0, MAX_HEADING_CHARS)
    if (text.length === 0 || state.blocks.length >= MAX_BLOCKS) {
        return
    }
    const url = resolveLinkUrl(node.attrs['href'] ?? '', baseUrl)
    if (url === null) {
        return
    }
    state.blocks.push({ type: 'link', text, url })
}

/**
 * 按顺序展开子节点：连续的内联内容合并成段落。
 *
 * @param node 容器节点
 * @param state 收集状态
 * @param baseUrl 文章地址
 * @returns 无
 */
function appendChildren(node: HtmlElementNode, state: BlockState, baseUrl: string): void {
    let run = ''
    /**
     * 把累积的内联文本落成一个段落。
     *
     * @returns 无
     */
    const flush = (): void => {
        const text = run
        run = ''
        pushParagraph(state, text)
    }
    for (const child of node.children) {
        if (state.blocks.length >= MAX_BLOCKS) {
            return
        }
        if (isTextNode(child)) {
            run += child.text
            continue
        }
        if (INLINE_TAGS.has(child.tag)) {
            run += child.tag === 'br' ? ' ' : textOfElement(child)
            continue
        }
        flush()
        appendBlockElement(child, state, baseUrl)
    }
    flush()
}

/**
 * 展开一个块级元素。
 *
 * @param node 元素节点
 * @param state 收集状态
 * @param baseUrl 文章地址
 * @returns 无
 */
function appendBlockElement(node: HtmlElementNode, state: BlockState, baseUrl: string): void {
    if (/^h[1-6]$/.test(node.tag)) {
        pushHeading(state, Number.parseInt(node.tag.slice(1), 10), textOfElement(node))
        return
    }
    if (node.tag === 'img') {
        pushImage(state, node, baseUrl)
        return
    }
    if (node.tag === 'a') {
        pushLink(state, node, baseUrl)
        return
    }
    if (BLOCK_TAGS.has(node.tag)) {
        pushParagraph(state, textOfElement(node))
        return
    }
    // div/section/ul/ol/figure 等容器继续向下展开。
    appendChildren(node, state, baseUrl)
}

/**
 * 解析特辑文章 HTML。
 *
 * @param html 原始 HTML
 * @param url 文章地址，用于补全相对地址
 * @returns 结构化文章；正文为空时 blocks 为空数组
 * @throws {AppError} 地址非法或 HTML 超过长度上限时抛出
 */
export function parseSpotlightArticleHtml(html: string, url: string): PixivSpotlightArticle {
    const baseUrl = assertSpotlightArticleUrl(url)
    if (html.length > MAX_SPOTLIGHT_HTML_CHARS) {
        throw new AppError('UNAVAILABLE', '特辑文章页面过大，无法在应用内解析')
    }
    const root = buildHtmlTree(html)
    const state: BlockState = { blocks: [], images: 0 }
    appendChildren(findContentRoot(root), state, baseUrl)
    return { url: baseUrl, title: readTitle(root), blocks: state.blocks }
}

/** 文章 HTML 抓取源。 */
export interface SpotlightArticleSource {
    /**
     * 按受限地址抓取文章 HTML。
     *
     * @param url 已通过域校验的文章地址
     * @returns HTML 文本
     */
    fetchArticleHtml(url: string): Promise<string>
}

/**
 * 抓取并解析特辑文章。
 *
 * 网络失败、非 200、解析为空都转成明确错误，绝不向上抛未处理异常。
 *
 * @param source 抓取源（通常是 Pixiv 客户端）
 * @param rawUrl 文章地址
 * @returns 结构化文章
 * @throws {AppError} 地址非法时为 BAD_REQUEST；抓取失败或内容为空时为 UNAVAILABLE
 */
export async function fetchSpotlightArticle(
    source: SpotlightArticleSource,
    rawUrl: string,
): Promise<PixivSpotlightArticle> {
    const url = assertSpotlightArticleUrl(rawUrl)
    let html: string
    try {
        html = await source.fetchArticleHtml(url)
    } catch (error) {
        if (error instanceof AppError) {
            throw error
        }
        throw new AppError('UNAVAILABLE', '特辑文章抓取失败，请稍后重试')
    }
    const article = parseSpotlightArticleHtml(html, url)
    if (article.blocks.length === 0) {
        throw new AppError('UNAVAILABLE', '特辑文章内容为空，无法在应用内打开')
    }
    return article
}
