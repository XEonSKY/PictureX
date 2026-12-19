import { signPayload, verifyPayload } from './hmac'

/** 文件 URL 默认有效期：10 分钟。 */
const defaultTtl = 10 * 60_000

/**
 * 生成指向本地文件的签名 URL。
 *
 * 仅用于把文件关联打开的文件交给渲染层预览；签名覆盖路径与过期时间。
 *
 * @param secret 共享密钥
 * @param filePath 文件绝对路径
 * @param ttlMs 有效期，默认 10 分钟
 * @param now 当前时间
 * @returns `pxfile://` URL
 * @throws {RangeError} 路径为空时抛出
 */
export function signFileUrl(
    secret: string,
    filePath: string,
    ttlMs = defaultTtl,
    now = Date.now(),
): string {
    if (filePath.trim() === '') {
        throw new RangeError('文件路径不能为空')
    }
    const expiresAt = now + ttlMs
    const encoded = Buffer.from(filePath, 'utf8').toString('base64url')
    const signature = signPayload(secret, `file:${encoded}:${String(expiresAt)}`)
    return `pxfile://local/file?exp=${String(expiresAt)}&sig=${signature}&p=${encoded}`
}

/**
 * 校验文件 URL 并返回原始路径。
 *
 * @param secret 共享密钥
 * @param url 待校验的 URL
 * @param now 当前时间
 * @returns 文件绝对路径；非法或过期返回 null
 */
export function verifyFileUrl(secret: string, url: string, now = Date.now()): string | null {
    let parsed: URL
    try {
        parsed = new URL(url)
    } catch {
        return null
    }
    if (parsed.protocol !== 'pxfile:' || parsed.host !== 'local') {
        return null
    }
    const encoded = parsed.searchParams.get('p')
    const signature = parsed.searchParams.get('sig')
    const expiresAt = Number(parsed.searchParams.get('exp'))
    if (!encoded || !signature || !Number.isFinite(expiresAt) || expiresAt <= now) {
        return null
    }
    if (!verifyPayload(secret, `file:${encoded}:${String(expiresAt)}`, signature)) {
        return null
    }
    try {
        return Buffer.from(encoded, 'base64url').toString('utf8')
    } catch {
        return null
    }
}
