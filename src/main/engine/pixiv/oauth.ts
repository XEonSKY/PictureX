/**
 * Pixiv OAuth 方案常量与 PKCE 工具。
 *
 * 与 PIXEZ（.agents/ref/lib/network/oauth_client.dart、crypto_plugin.dart）保持同款：
 * - 公开的 Android 客户端 client_id / client_secret；
 * - PKCE code_verifier 为 128 位，字符集 A-Z a-z 0-9 - . _ ~；
 * - code_challenge = base64url(sha256(code_verifier))，去掉末尾 '='；
 * - 登录入口固定 client=pixiv-android。
 */
import { createHash, randomInt } from 'node:crypto'

/** PIXEZ 使用的 OAuth 客户端 ID。 */
export const pixivOAuthClientId = 'MOBrBDS8blbauoSck0ZfDbtuzpyT'

/** PIXEZ 使用的 OAuth 客户端密钥。 */
export const pixivOAuthClientSecret = 'lsACyCD94FhDUtGTXi3QzcFE2uU1hqtDaKeqrdwj'

/** Pixiv 授权回调地址（与 PIXEZ code2Token 的 redirect_uri 一致）。 */
export const pixivOAuthRedirectUri = 'https://app-api.pixiv.net/web/v1/users/auth/pixiv/callback'

/** 与 PIXEZ CryptoPlugin.randomKeySet 一致的 code_verifier 字符集。 */
const codeVerifierCharset = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~'

/** 与 PIXEZ CryptoPlugin.getCodeVer 一致的 verifier 长度。 */
const codeVerifierLength = 128

/**
 * 生成 PKCE code_verifier（128 位，字符集与 PIXEZ 一致）。
 *
 * @returns code_verifier
 */
export function generatePixivCodeVerifier(): string {
    let verifier = ''
    for (let index = 0; index < codeVerifierLength; index += 1) {
        verifier += codeVerifierCharset[randomInt(codeVerifierCharset.length)]
    }
    return verifier
}

/**
 * 计算 PKCE code_challenge（sha256 + base64url 去填充，与 PIXEZ 一致）。
 *
 * @param verifier code_verifier
 * @returns code_challenge
 */
export function pixivCodeChallenge(verifier: string): string {
    return createHash('sha256').update(verifier, 'ascii').digest('base64url')
}

/**
 * 构造 Pixiv 网页登录地址（与 PIXEZ generateWebviewUrl 一致，不附加自定义 query）。
 *
 * @param challenge code_challenge
 * @returns 登录 URL
 */
export function buildPixivLoginUrl(challenge: string): string {
    return (
        'https://app-api.pixiv.net/web/v1/login' +
        `?code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256&client=pixiv-android`
    )
}
