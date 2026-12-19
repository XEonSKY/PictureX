import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { moduleFetch } from '../net/proxy'
import { mimeToExtension } from './mime'

/** 缓存远程文件参数。 */
export interface CacheRemoteFileOptions {
    /** 数据目录 */
    readonly dataDir: string
    /** 远程地址 */
    readonly url: string
    /** 附加请求头，例如 Pixiv Referer */
    readonly headers?: Record<string, string>
    /** 注入 fetch，便于测试 */
    readonly fetchImpl?: typeof fetch
    /** 允许的最大字节数，默认 32 MB */
    readonly maxBytes?: number
    /** 允许下载的域名后缀，默认 Pixiv 图床 */
    readonly allowedHostSuffixes?: readonly string[]
    /**
     * 缓存根下的子目录，多段时逐级拼接，例如 `pixiv/thumb`。
     *
     * 缺省仍是 `remote`；传入 `..`、绝对路径或空段会被拒绝，避免写到缓存根之外。
     */
    readonly subdir?: string
}

/** 缓存远程文件结果。 */
export interface CacheRemoteFileResult {
    /** 缓存键，可直接用于 `signCacheUrl` */
    readonly key: string
    /** 绝对路径 */
    readonly path: string
    /** 字节数 */
    readonly bytes: number
}

/** 默认允许下载的域名后缀。 */
const defaultHostSuffixes: readonly string[] = ['pximg.net', 'pixiv.net']

/**
 * 判断域名是否在白名单内。
 *
 * @param host 主机名
 * @param suffixes 允许的后缀
 * @returns 是否允许
 */
function isAllowedHost(host: string, suffixes: readonly string[]): boolean {
    const lower = host.toLowerCase()
    return suffixes.some((suffix) => lower === suffix || lower.endsWith(`.${suffix}`))
}

/**
 * 读取响应体，超过上限时中止。
 *
 * 逐块累加而不是先看 `content-length`，避免服务端不声明长度或谎报长度。
 *
 * @param response 响应
 * @param maxBytes 字节上限
 * @returns 完整字节
 * @throws {Error} 超过上限或响应不可读时抛出
 */
async function readLimited(response: Response, maxBytes: number): Promise<Buffer> {
    const declared = Number(response.headers.get('content-length') ?? 0)
    if (Number.isFinite(declared) && declared > maxBytes) {
        throw new Error(`远程文件超过 ${String(maxBytes)} 字节上限`)
    }
    if (!response.body) {
        return Buffer.from(await response.arrayBuffer())
    }
    const reader = response.body.getReader()
    const chunks: Buffer[] = []
    let total = 0
    for (;;) {
        const { done, value } = await reader.read()
        if (done) {
            break
        }
        total += value.byteLength
        if (total > maxBytes) {
            await reader.cancel()
            throw new Error(`远程文件超过 ${String(maxBytes)} 字节上限`)
        }
        chunks.push(Buffer.from(value))
    }
    return Buffer.concat(chunks)
}

/**
 * 校验缓存子目录。
 *
 * 只接受由普通路径段组成的相对路径，防止经由参数跳出缓存根。
 *
 * @param subdir 子目录
 * @returns 规范化后的子目录
 * @throws {Error} 含空段、`.`、`..` 或绝对路径时抛出
 */
function resolveSubdir(subdir: string | undefined): string {
    if (subdir === undefined) {
        return 'remote'
    }
    const segments = subdir.split(/[\\/]+/).filter((segment) => segment.length > 0)
    if (segments.length === 0 || segments.some((segment) => segment === '.' || segment === '..')) {
        throw new Error(`缓存子目录非法：${subdir}`)
    }
    if (/^[a-zA-Z]:/.test(subdir) || subdir.startsWith('/') || subdir.startsWith('\\')) {
        throw new Error(`缓存子目录非法：${subdir}`)
    }
    return segments.join('/')
}

/**
 * 下载远程文件并写入缓存目录。
 *
 * 文件名由 URL 的 SHA-256 前 32 位与扩展名组成，重复下载会覆盖同一文件。
 *
 * @param options 缓存参数
 * @returns 缓存键与路径
 * @throws {Error} 网络请求失败、响应非 2xx 或超出体积上限时抛出
 */
export async function cacheRemoteFile(
    options: CacheRemoteFileOptions,
): Promise<CacheRemoteFileResult> {
    const fetcher = options.fetchImpl ?? moduleFetch('pixiv')
    let parsed: URL
    try {
        parsed = new URL(options.url)
    } catch {
        throw new Error('远程地址非法')
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        throw new Error('远程地址协议不受支持')
    }
    // 域名白名单：避免渲染层传入任意 URL 后变成「任意地址下载原语」。
    if (!isAllowedHost(parsed.hostname, options.allowedHostSuffixes ?? defaultHostSuffixes)) {
        throw new Error(`远程地址不在允许的域名内：${parsed.hostname}`)
    }
    const response = await fetcher(options.url, {
        headers: options.headers,
    })
    if (!response.ok) {
        throw new Error(`远程文件下载失败：HTTP ${String(response.status)}`)
    }
    const buffer = await readLimited(response, options.maxBytes ?? 32 * 1024 * 1024)
    // MIME 白名单由共享映射承担：未知类型一律落成 .bin，避免 html/svg 被当作图片回源执行。
    const ext = mimeToExtension(response.headers.get('content-type') ?? '') ?? 'bin'
    const digest = createHash('sha256').update(options.url).digest('hex').slice(0, 32)
    const key = `${digest}.${ext}`
    const directory = join(options.dataDir, 'cache', resolveSubdir(options.subdir))
    mkdirSync(directory, { recursive: true })
    const target = join(directory, key)
    writeFileSync(target, buffer)
    return { key, path: target, bytes: buffer.length }
}
