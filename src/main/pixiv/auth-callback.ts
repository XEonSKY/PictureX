/** Pixiv OAuth 回调解析结果。 */
export interface PixivAuthCallback {
    /** 授权码 */
    readonly code: string
    /** 回调回传的 state；部分流程不返回，此时为空串 */
    readonly state: string
}

/**
 * 校验回调 state。
 *
 * Pixiv 的 `pixiv://account/login` 回调只保证带 code，部分登录流程不会回传 state；
 * 缺失时依靠一次性 pending 会话与 PKCE verifier 绑定，明确回传但不一致才拒绝。
 *
 * @param callbackState 回调携带的 state，缺失为空串
 * @param pendingState 本次授权生成的 state
 * @returns 是否接受
 */
export function matchesPixivState(callbackState: string, pendingState: string): boolean {
    return callbackState === '' || callbackState === pendingState
}

/**
 * 从回调 URL 提取授权码。
 *
 * @param url 回调地址
 * @returns 授权码与 state；没有授权码时返回 null
 */
export function readPixivCallbackCode(url: string): PixivAuthCallback | null {
    if (
        !url.startsWith('pixiv://account/login') &&
        !url.startsWith('https://app-api.pixiv.net/web/v1/users/auth/pixiv/callback')
    ) {
        return null
    }
    try {
        const params = new URL(url).searchParams
        const code = params.get('code')
        if (!code) {
            return null
        }
        return { code, state: params.get('state') ?? '' }
    } catch {
        return null
    }
}
