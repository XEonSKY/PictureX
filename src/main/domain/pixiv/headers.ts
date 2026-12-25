import { createHash } from 'node:crypto'

/**
 * Pixiv 客户端请求头。
 *
 * 与 PIXEZ 的 api_client.dart / oauth_client.dart 保持同款：
 * - API（含图片请求）：PixivAndroidApp/5.0.155 (Android 10.0; Pixel C)，App-Version 5.0.166；
 * - OAuth 登录/换发：PixivAndroidApp/5.0.155 (Android 6.0; Pixel C)，App-Version 5.0.166；
 * - X-Client-Hash = md5(X-Client-Time + salt)。
 */

/** PIXEZ / 官方 Android 客户端使用的哈希盐值。 */
const clientHashSalt = '28c1fdd170a5204386cb1313c7077b34f83e4aaf4aa829ce78c231e05b0bae2c'

/** PIXEZ 使用的 App-Version。 */
const appVersion = '5.0.166'

/** API 客户端的 User-Agent 与系统版本（对齐 PIXEZ api_client.dart）。 */
const apiOsVersion = 'Android 10.0'
const apiUserAgent = `PixivAndroidApp/5.0.155 (${apiOsVersion}; Pixel C)`

/** OAuth 客户端的 User-Agent 与系统版本（对齐 PIXEZ oauth_client.dart）。 */
const oauthOsVersion = 'Android 6.0'
const oauthUserAgent = `PixivAndroidApp/5.0.155 (${oauthOsVersion}; Pixel C)`

/**
 * 网页端标签详情请求使用的浏览器 User-Agent。
 *
 * 标签详情图标来自 Pixiv 网页公开接口 `/ajax/search/tags/{tag}`，不是 app-api；
 * 网页接口按浏览器请求返回 JSON，沿用 App 的 UA 可能被风控或返回裁剪后的字段。
 */
const webUserAgent =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

/** 当前 API 请求的 Accept-Language；随应用界面语言切换（PIXEZ 默认 zh-CN）。 */
let acceptLanguage = 'zh-CN'

/**
 * 设置 Pixiv API 请求的语言。
 *
 * 只接受应用支持的两种语言；其余回落到 PIXEZ 默认的 zh-CN。
 *
 * @param language 应用语言（`zh-CN` / `en-US`）
 * @returns 无
 */
export function configurePixivLanguage(language: string): void {
    acceptLanguage = language.toLowerCase().startsWith('en') ? 'en-US' : 'zh-CN'
}

/**
 * 把时间格式化为 Pixiv 期望的 `yyyy-MM-dd'T'HH:mm:ss+00:00`。
 *
 * @param time 毫秒时间戳
 * @returns 带固定时区后缀的 ISO 时间
 */
function formatClientTime(time: number): string {
    const iso = new Date(time).toISOString()
    return `${iso.slice(0, 19)}+00:00`
}

/**
 * 计算 `X-Client-Hash`。
 *
 * @param clientTime `X-Client-Time` 的值
 * @returns 小写十六进制 MD5
 */
function computeClientHash(clientTime: string): string {
    return createHash('md5').update(`${clientTime}${clientHashSalt}`, 'utf8').digest('hex')
}

/** 构造请求头参数。 */
export interface PixivHeaderOptions {
    /** 当前时间戳，默认 `Date.now()` */
    readonly now?: number
}

/**
 * 构造通用客户端头（时间与哈希）。
 *
 * @param options 请求头参数
 * @returns 基础请求头
 */
function baseHeaders(options: PixivHeaderOptions): Record<string, string> {
    const time = formatClientTime(options.now ?? Date.now())
    return {
        'X-Client-Time': time,
        'X-Client-Hash': computeClientHash(time),
    }
}

/**
 * 构造 API / 图片请求头（不含 Authorization）。
 *
 * @param options 请求头参数
 * @returns 可直接展开到 fetch headers 的对象
 */
export function pixivAppHeaders(options: PixivHeaderOptions = {}): Record<string, string> {
    return {
        ...baseHeaders(options),
        'User-Agent': apiUserAgent,
        'Accept-Language': acceptLanguage,
        'App-OS': 'Android',
        'App-OS-Version': apiOsVersion,
        'App-Version': appVersion,
    }
}

/**
 * 构造 OAuth（登录/刷新/授权码换发）请求头。
 *
 * @param options 请求头参数
 * @returns 可直接展开到 fetch headers 的对象
 */
export function pixivOAuthHeaders(options: PixivHeaderOptions = {}): Record<string, string> {
    return {
        ...baseHeaders(options),
        'User-Agent': oauthUserAgent,
        'Accept-Language': 'zh-CN',
        'App-OS': 'Android',
        'App-OS-Version': oauthOsVersion,
        'App-Version': appVersion,
    }
}

/**
 * 构造 Pixiv 网页公开接口（标签详情）请求头。
 *
 * 网页接口同样校验 `X-Client-Time/Hash` 时不依赖它们；这里保留以与客户端的
 * 其它请求一致，并显式声明 JSON 接受类型与站内 Referer。
 *
 * @param options 请求头参数
 * @returns 可直接展开到 fetch headers 的对象
 */
export function pixivWebHeaders(options: PixivHeaderOptions = {}): Record<string, string> {
    return {
        ...baseHeaders(options),
        'User-Agent': webUserAgent,
        'Accept-Language': acceptLanguage,
        Accept: 'application/json',
        Referer: 'https://www.pixiv.net/',
    }
}
