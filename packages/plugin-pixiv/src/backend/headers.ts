import { createHash } from 'node:crypto'

/**
 * Pixiv Android 客户端使用的哈希盐值。
 *
 * 官方 App 以 `md5(X-Client-Time + salt)` 生成 `X-Client-Hash`，
 * 服务端据此判断请求是否来自受支持的客户端。
 */
const clientHashSalt = '28c1fdd170a5204386cb1313c7077b34f83e4aaf4aa829ce78c231e05b0bae2c'

/** 默认客户端标识，用于 User-Agent 与 App-Version。 */
const clientVersion = '5.0.234'

/** 默认系统标识。 */
const clientOsVersion = 'Android 11'

/** 当前 `Accept-Language`；随应用界面语言切换。 */
let acceptLanguage = 'zh-cn'

/**
 * 设置 Pixiv 请求的语言。
 *
 * Pixiv 用 `Accept-Language` 决定作品标题与说明的返回语言，固定 `zh-cn` 会让
 * 英文界面下也回中文内容。只接受 `zh` / `en` 前缀，其余回落到中文。
 *
 * @param language 应用语言（`zh-CN` / `en-US`）
 * @returns 无
 */
export function configurePixivLanguage(language: string): void {
    acceptLanguage = language.toLowerCase().startsWith('en') ? 'en-us' : 'zh-cn'
}

/**
 * 把时间格式化为 Pixiv 期望的 `yyyy-MM-dd'T'HH:mm:ss+00:00`。
 *
 * 与 `toISOString()` 的区别在于去掉毫秒并固定 `+00:00` 时区后缀，
 * 官方客户端正是这种写法，服务端对格式较敏感。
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
    /** 客户端版本，默认内置版本号 */
    readonly appVersion?: string
    /** 系统版本标识，默认内置值 */
    readonly osVersion?: string
}

/**
 * 构造 Pixiv API 与 OAuth 端点共用的请求头。
 *
 * 只包含与鉴权无关的客户端标识；`Authorization` 由调用方按 access token 追加。
 * 测试可注入 `now` 以获得稳定哈希。
 *
 * @param options 请求头参数
 * @returns 可直接展开到 fetch headers 的对象
 */
export function pixivAppHeaders(options: PixivHeaderOptions = {}): Record<string, string> {
    const time = formatClientTime(options.now ?? Date.now())
    const version = options.appVersion ?? clientVersion
    const osVersion = options.osVersion ?? clientOsVersion
    return {
        'X-Client-Time': time,
        'X-Client-Hash': computeClientHash(time),
        'User-Agent': `PixivAndroidApp/${version} (${osVersion}; Pixel 5)`,
        'App-OS': 'android',
        'App-OS-Version': osVersion,
        'App-Version': version,
        'Accept-Language': acceptLanguage,
    }
}
