import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { pixivCredentialsFile } from './paths'
import { AppError } from '@picturex/contracts'
import { pixivFetch } from './pixiv-connection'
import { pixivAppHeaders } from './headers'

/** OAuth 客户端 ID（Pixiv Android 公开客户端）。 */
const clientId = 'MOBrBDS8blbauoSck0ZfDbtuzpyT'

/** OAuth 客户端密钥（Pixiv Android 公开客户端）。 */
const clientSecret = 'lsACyCD94FhDUtGTXi3QzcFE2uU1hqtDaKeqrdwj'

/**
 * 凭据始终写在自己的一把文件里（`pixiv.json`），与 `config.json`、数据库分开：
 * 设置损坏或迁移不会带倒令牌，备份令牌也不用整份拷贝设置。
 */

/** 加密凭据的文件结构。 */
interface SealedCredentials {
    /** 结构版本 */
    readonly v: 2
    /** 初始化向量（base64） */
    readonly iv: string
    /** GCM 认证标签（base64） */
    readonly tag: string
    /** 密文（base64） */
    readonly data: string
}

/**
 * 读取主进程注入的凭据加密密钥。
 *
 * 密钥由 Electron `safeStorage` 保护后落盘，引擎进程只拿到解密后的 32 字节，
 * 因此即使数据目录被拷贝，没有当前系统账户也无法还原 refresh token。
 *
 * @returns 32 字节密钥；未注入或长度非法时返回 null
 */
function credentialKey(): Buffer | null {
    const raw = process.env['PX_CREDENTIAL_KEY']
    if (!raw) {
        return null
    }
    const key = Buffer.from(raw, 'base64')
    return key.length === 32 ? key : null
}

/**
 * 用 AES-256-GCM 封装凭据。
 *
 * @param credentials 凭据
 * @param key 32 字节密钥
 * @returns 可落盘的密封结构
 */
function sealCredentials(credentials: PixivCredentials, key: Buffer): SealedCredentials {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', key, iv)
    const data = Buffer.concat([cipher.update(JSON.stringify(credentials), 'utf8'), cipher.final()])
    return {
        v: 2,
        iv: iv.toString('base64'),
        tag: cipher.getAuthTag().toString('base64'),
        data: data.toString('base64'),
    }
}

/**
 * 解开密封的凭据。
 *
 * @param sealed 密封结构
 * @param key 32 字节密钥
 * @returns 凭据；密钥不匹配或数据损坏时返回 null
 */
function openCredentials(sealed: SealedCredentials, key: Buffer): PixivCredentials | null {
    try {
        const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(sealed.iv, 'base64'))
        decipher.setAuthTag(Buffer.from(sealed.tag, 'base64'))
        const plain = Buffer.concat([
            decipher.update(Buffer.from(sealed.data, 'base64')),
            decipher.final(),
        ])
        return normalizeCredentials(JSON.parse(plain.toString('utf8')) as Partial<PixivCredentials>)
    } catch {
        return null
    }
}

/**
 * 把任意 JSON 归一化为凭据结构。
 *
 * @param raw 原始对象
 * @returns 凭据；缺少必要字段时返回 null
 */
function normalizeCredentials(raw: Partial<PixivCredentials>): PixivCredentials | null {
    if (typeof raw.refreshToken !== 'string' || typeof raw.accessToken !== 'string') {
        return null
    }
    return {
        refreshToken: raw.refreshToken,
        accessToken: raw.accessToken,
        accessTokenExpiresAt:
            typeof raw.accessTokenExpiresAt === 'number' ? raw.accessTokenExpiresAt : 0,
        lastSyncAt: typeof raw.lastSyncAt === 'number' ? raw.lastSyncAt : null,
        userId: typeof raw.userId === 'string' && raw.userId.length > 0 ? raw.userId : null,
        userName: typeof raw.userName === 'string' && raw.userName.length > 0 ? raw.userName : null,
    }
}

/** Refresh token 登录后的凭据。 */
export interface PixivCredentials {
    /** 刷新令牌 */
    readonly refreshToken: string
    /** 访问令牌 */
    readonly accessToken: string
    /** 访问令牌过期时间戳 */
    readonly accessTokenExpiresAt: number
    /** 最近同步时间戳 */
    readonly lastSyncAt: number | null
    /** 登录账号的用户 ID，用于收藏列表等需要 user_id 的接口 */
    readonly userId?: string | null
    /** 登录账号的昵称，仅用于界面展示 */
    readonly userName?: string | null
}

/**
 * 交换刷新令牌为访问令牌。
 *
 * 请求头包含 `X-Client-Time` 与 `X-Client-Hash`，缺失时官方端点会以 403 拒绝；
 * 响应中的 `user` 节点用于补全收藏列表所需的 `user_id`。
 *
 * @param refreshToken 刷新令牌
 * @param fetchImpl 注入 fetch，便于测试
 * @param now 注入时钟，用于生成稳定的客户端哈希
 * @returns 新凭据
 * @throws {AppError} 令牌无效或网络失败时抛出
 */
export async function exchangeRefreshToken(
    refreshToken: string,
    fetchImpl: typeof fetch = pixivFetch(),
    now = Date.now(),
): Promise<PixivCredentials> {
    const body = new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        get_secure_url: 'true',
        include_policy: 'true',
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
    })
    let response: Response
    try {
        response = await fetchImpl('https://oauth.secure.pixiv.net/auth/token', {
            method: 'POST',
            headers: {
                ...pixivAppHeaders({ now }),
                'Content-Type': 'application/x-www-form-urlencoded',
            },
            body: body.toString(),
        })
    } catch {
        throw new AppError('UNAVAILABLE', '无法连接 Pixiv 登录服务')
    }
    if (response.status === 400 || response.status === 401 || response.status === 403) {
        throw new AppError('BAD_REQUEST', '刷新令牌无效或已过期')
    }
    if (!response.ok) {
        throw new AppError('UNAVAILABLE', `Pixiv 登录失败：HTTP ${String(response.status)}`)
    }
    const payload = (await response.json()) as {
        response?: {
            access_token?: unknown
            refresh_token?: unknown
            expires_in?: unknown
            user?: { id?: unknown; name?: unknown }
        }
    }
    const data = payload.response
    if (!data || typeof data.access_token !== 'string') {
        throw new AppError('UNAVAILABLE', 'Pixiv 登录响应缺少访问令牌')
    }
    const expiresIn = Number(data.expires_in ?? 3600)
    return {
        refreshToken:
            typeof data.refresh_token === 'string' && data.refresh_token.length > 0
                ? data.refresh_token
                : refreshToken,
        accessToken: data.access_token,
        accessTokenExpiresAt: now + expiresIn * 1000,
        lastSyncAt: null,
        userId: typeof data.user?.id === 'string' ? data.user.id : null,
        userName: typeof data.user?.name === 'string' ? data.user.name : null,
    }
}

/**
 * 用 OAuth 授权码换取凭据。
 *
 * 与 PIXEZ 的登录窗口同一套参数：PKCE code_verifier + 授权码回调地址。
 *
 * @param code 授权码
 * @param verifier PKCE code_verifier
 * @param fetchImpl 注入 fetch
 * @param now 注入时钟
 * @returns 新凭据
 * @throws {AppError} 授权码无效或网络失败时抛出
 */
export async function exchangeAuthorizationCode(
    code: string,
    verifier: string,
    fetchImpl: typeof fetch = pixivFetch(),
    now = Date.now(),
): Promise<PixivCredentials> {
    const body = new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        code,
        code_verifier: verifier,
        grant_type: 'authorization_code',
        include_policy: 'true',
        get_secure_url: 'true',
        redirect_uri: 'https://app-api.pixiv.net/web/v1/users/auth/pixiv/callback',
    })
    let response: Response
    try {
        response = await fetchImpl('https://oauth.secure.pixiv.net/auth/token', {
            method: 'POST',
            headers: {
                ...pixivAppHeaders({ now }),
                'Content-Type': 'application/x-www-form-urlencoded',
            },
            body: body.toString(),
        })
    } catch {
        throw new AppError('UNAVAILABLE', '无法连接 Pixiv 登录服务')
    }
    if (response.status === 400 || response.status === 401 || response.status === 403) {
        throw new AppError('BAD_REQUEST', '授权码无效或已过期')
    }
    if (!response.ok) {
        throw new AppError('UNAVAILABLE', `Pixiv 登录失败：HTTP ${String(response.status)}`)
    }
    const payload = (await response.json()) as {
        response?: {
            access_token?: unknown
            refresh_token?: unknown
            expires_in?: unknown
            user?: { id?: unknown; name?: unknown }
        }
    }
    const data = payload.response
    if (!data || typeof data.access_token !== 'string' || typeof data.refresh_token !== 'string') {
        throw new AppError('UNAVAILABLE', 'Pixiv 登录响应缺少令牌')
    }
    const expiresIn = Number(data.expires_in ?? 3600)
    return {
        refreshToken: data.refresh_token,
        accessToken: data.access_token,
        accessTokenExpiresAt: now + expiresIn * 1000,
        lastSyncAt: null,
        userId: typeof data.user?.id === 'string' ? data.user.id : null,
        userName: typeof data.user?.name === 'string' ? data.user.name : null,
    }
}

/**
 * 判断凭据当前以何种方式保存。
 *
 * `plaintext` 表示系统安全存储不可用，令牌以 `0600` 权限写在独立文件里；
 * 设置页据此提示风险，避免用户以为它和加密保存一样安全。
 *
 * @returns 保存方式
 */
export function credentialStorageMode(): 'encrypted' | 'plaintext' {
    return credentialKey() ? 'encrypted' : 'plaintext'
}

/**
 * 保存 Pixiv 凭据。
 *
 * 始终写入独立的 `pixiv.json`：有系统密钥时是 AES-256-GCM 密文，
 * 没有密钥时是 `0600` 权限的明文，由设置页提示风险。
 *
 * @param dataDir 数据目录
 * @param credentials 凭据
 * @returns 无
 */
export function savePixivCredentials(dataDir: string, credentials: PixivCredentials): void {
    const path = pixivCredentialsFile(dataDir)
    mkdirSync(dirname(path), { recursive: true })
    const key = credentialKey()
    const payload = key ? sealCredentials(credentials, key) : credentials
    writeFileSync(path, `${JSON.stringify(payload, null, 4)}\n`, { mode: 0o600 })
}

/**
 * 读取 Pixiv 凭据。
 *
 * 同时支持加密结构与早期版本的明文结构，明文在下次保存时会自动升级为密文。
 *
 * @param dataDir 数据目录
 * @returns 凭据，未配置、损坏或缺少密钥时返回 null
 */
export function readPixivCredentials(dataDir: string): PixivCredentials | null {
    const path = pixivCredentialsFile(dataDir)
    if (!existsSync(path)) {
        return null
    }
    try {
        const raw = JSON.parse(readFileSync(path, 'utf8')) as
            Partial<PixivCredentials> | SealedCredentials
        if ('v' in raw && raw.v === 2) {
            const key = credentialKey()
            return key ? openCredentials(raw, key) : null
        }
        return normalizeCredentials(raw as Partial<PixivCredentials>)
    } catch {
        return null
    }
}

/**
 * 清除 Pixiv 凭据。
 *
 * @param dataDir 数据目录
 * @returns 无
 */
export function clearPixivCredentials(dataDir: string): void {
    rmSync(pixivCredentialsFile(dataDir), { force: true })
}

/** 读取可用凭据的参数。 */
export interface EnsureCredentialsOptions {
    /** 注入 fetch，便于测试 */
    readonly fetchImpl?: typeof fetch
    /** 注入时钟 */
    readonly now?: () => number
    /** 强制刷新，即使访问令牌尚未过期 */
    readonly forceRefresh?: boolean
}

/**
 * 读取可用凭据，必要时用刷新令牌换取新的访问令牌。
 *
 * 缺少用户 ID（早期版本保存的凭据）或访问令牌过期时都会刷新一次，
 * 刷新结果立即落盘，避免每次同步重复换发。
 *
 * @param dataDir 数据目录
 * @param options 读取参数
 * @returns 可用凭据
 * @throws {AppError} 未登录、刷新失败或缺失访问令牌时抛出
 */
export async function ensurePixivCredentials(
    dataDir: string,
    options: EnsureCredentialsOptions = {},
): Promise<PixivCredentials> {
    const stored = readPixivCredentials(dataDir)
    if (!stored) {
        throw new AppError('UNAVAILABLE', '请先登录 Pixiv')
    }
    const now = options.now?.() ?? Date.now()
    const usable =
        !options.forceRefresh &&
        stored.accessToken.length > 0 &&
        stored.accessTokenExpiresAt > now &&
        typeof stored.userId === 'string' &&
        stored.userId.length > 0
    if (usable) {
        return stored
    }
    const refreshed = await exchangeRefreshToken(
        stored.refreshToken,
        options.fetchImpl ?? pixivFetch(),
        now,
    )
    if (refreshed.accessToken.length === 0) {
        throw new AppError('UNAVAILABLE', '请先登录 Pixiv')
    }
    const next: PixivCredentials = {
        ...refreshed,
        lastSyncAt: stored.lastSyncAt,
        userId: refreshed.userId ?? stored.userId ?? null,
        userName: refreshed.userName ?? stored.userName ?? null,
    }
    savePixivCredentials(dataDir, next)
    return next
}
