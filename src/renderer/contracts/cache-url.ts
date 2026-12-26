import { signPayload, verifyPayload } from './hmac'

/**
 * 缓存键允许的字符。
 *
 * 三种形态：单文件名（cache/remote）、一级分区前缀（cache/pixiv/&lt;分区&gt;），
 * 以及图片 pack 的 `profile/<分区>/<键>`；除此之外禁止多层路径。
 */
const keyPattern =
    /^(?:(?:[a-z]+\/)|(?:profile\/(?:avatar|cover|thumb|large|original)\/))?[a-zA-Z0-9._-]+$/

/** 允许作为子目录前缀的缓存分区：只有这些目录会被协议层解析。 */
const allowedPrefixes = new Set(['thumb', 'large', 'avatar', 'cover', 'original'])

/**
 * 生成缓存文件访问地址。
 *
 * @param secret 共享密钥
 * @param key 缓存键（仅文件名，不含路径）
 * @param ttlMs 有效期，默认 10 分钟
 * @param now 当前时间
 * @returns `pxcache://` 地址
 * @throws {RangeError} 缓存键非法时抛出
 */
export function signCacheUrl(
    secret: string,
    key: string,
    ttlMs = 10 * 60_000,
    now = Date.now(),
): string {
    if (!keyPattern.test(key) || key === '.' || key === '..') {
        throw new RangeError('缓存键非法')
    }
    const expiresAt = now + ttlMs
    const payload = `cache:${key}:${String(expiresAt)}`
    const signature = signPayload(secret, payload)
    return `pxcache://file/${key}?exp=${String(expiresAt)}&sig=${signature}`
}

/**
 * 校验缓存文件地址。
 *
 * @param secret 共享密钥
 * @param url 待校验地址
 * @param now 当前时间
 * @returns 缓存键；非法返回 null
 */
export function verifyCacheUrl(secret: string, url: string, now = Date.now()): string | null {
    let parsed: URL
    try {
        parsed = new URL(url)
    } catch {
        return null
    }
    if (parsed.protocol !== 'pxcache:' || parsed.host !== 'file') {
        return null
    }
    const segments = parsed.pathname.split('/').filter((segment) => segment.length > 0)
    // 允许三种形态：单文件名（cache/remote）、「分区/文件名」（cache/pixiv/<分区>），
    // 以及图片 pack 的「profile/<分区>/<键>」。
    const prefix = segments[0] ?? ''
    const profilePrefix = segments[1] ?? ''
    if (segments.length === 2 && !allowedPrefixes.has(prefix)) {
        return null
    }
    if (
        segments.length === 3 &&
        !(
            prefix === 'profile' &&
            ['avatar', 'cover', 'thumb', 'large', 'original'].includes(profilePrefix)
        )
    ) {
        return null
    }
    if (segments.length > 3) {
        return null
    }
    const key = segments.join('/')
    if (!key || !keyPattern.test(key) || key === '.' || key === '..') {
        return null
    }
    const expiresAt = Number(parsed.searchParams.get('exp'))
    const signature = parsed.searchParams.get('sig')
    if (!Number.isFinite(expiresAt) || !signature || expiresAt <= now) {
        return null
    }
    if (!verifyPayload(secret, `cache:${key}:${String(expiresAt)}`, signature)) {
        return null
    }
    return key
}
