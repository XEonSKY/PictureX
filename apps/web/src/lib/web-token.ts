/** 页面会话令牌的 Cookie 名：HttpOnly，只由浏览器自动携带。 */
export const WEB_TOKEN_COOKIE = 'px_web_token'

/**
 * 引擎 API 的令牌请求头名。
 *
 * 只供非浏览器客户端（命令行、脚本、调试工具）使用；浏览器页面一律走 Cookie，
 * 页面脚本拿不到令牌，也无法把令牌外带。
 */
export const WEB_TOKEN_HEADER = 'x-px-web-token'
