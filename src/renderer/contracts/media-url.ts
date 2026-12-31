import { signPayload, verifyPayload } from './hmac'
import { thumbMediumSize } from './thumbnail-sizes'

/** 媒体 URL 类型：缩略图、原图与查看器可显示的原图预览。 */
type MediaUrlKind = 'thumb' | 'original' | 'preview'

/** 签名参数。 */
export interface SignMediaUrlInput {
    /** 媒体类型 */
    readonly kind: MediaUrlKind
    /** 相册 ID */
    readonly albumId: number
    /** 资产序号 */
    readonly seq: number
    /** 缩略图尺寸，仅 thumb 使用 */
    readonly size?: number
    /** 内容版本；存在时纳入签名并写入查询参数，使重建后的 URL 发生变化 */
    readonly rev?: string
}

/** 校验结果。 */
export interface VerifiedMediaUrl {
    /** 媒体类型 */
    readonly kind: MediaUrlKind
    /** 相册 ID */
    readonly albumId: number
    /** 资产序号 */
    readonly seq: number
    /** 缩略图尺寸 */
    readonly size: number | null
    /** 内容版本 */
    readonly rev: string | null
}

/** 相册 ID 文本：本地自增正整数。 */
const albumPattern = /^[1-9][0-9]*$/

/**
 * 生成带签名与有效期的媒体 URL。
 *
 * 路径只包含十六进制 ID 与数字，天然拒绝路径穿越。
 *
 * @param secret 共享密钥
 * @param input 签名参数
 * @param ttlMs 有效期，默认 10 分钟
 * @param now 当前时间
 * @returns `pxasset://` URL
 * @throws {RangeError} 参数非法时抛出
 */
export function signMediaUrl(
    secret: string,
    input: SignMediaUrlInput,
    ttlMs = 10 * 60_000,
    now = Date.now(),
): string {
    if (
        !Number.isInteger(input.albumId) ||
        input.albumId < 1 ||
        !Number.isInteger(input.seq) ||
        input.seq < 1
    ) {
        throw new RangeError('媒体 URL 参数非法')
    }
    // 只有缩略图带尺寸；原图与查看器预览都走 full 段，尺寸固定为 null。
    const size = input.kind === 'thumb' ? (input.size ?? thumbMediumSize) : null
    const expiresAt = now + ttlMs
    const rev = input.rev && input.rev.length > 0 ? input.rev : null
    const payload =
        rev === null
            ? `${input.kind}:${input.albumId}:${String(input.seq)}:${String(size)}:${String(expiresAt)}`
            : `${input.kind}:${input.albumId}:${String(input.seq)}:${String(size)}:${rev}:${String(expiresAt)}`
    const signature = signPayload(secret, payload)
    const path = input.kind === 'thumb' ? `${String(size)}` : 'full'
    const revQuery = rev === null ? '' : `&rev=${encodeURIComponent(rev)}`
    return `pxasset://media/${input.kind}/${input.albumId}/${String(input.seq)}/${path}?exp=${String(expiresAt)}${revQuery}&sig=${signature}`
}

/**
 * 校验媒体 URL 的签名与有效期。
 *
 * @param secret 共享密钥
 * @param url 待校验 URL
 * @param now 当前时间
 * @returns 校验后的参数；非法返回 null
 */
export function verifyMediaUrl(
    secret: string,
    url: string,
    now = Date.now(),
): VerifiedMediaUrl | null {
    let parsed: URL
    try {
        parsed = new URL(url)
    } catch {
        return null
    }
    if (parsed.protocol !== 'pxasset:' || parsed.host !== 'media') {
        return null
    }
    const segments = parsed.pathname.split('/').filter((segment) => segment.length > 0)
    if (segments.length !== 4) {
        return null
    }
    const [kind, album, seqText, sizeText] = segments
    if (kind !== 'thumb' && kind !== 'original' && kind !== 'preview') {
        return null
    }
    const seq = Number(seqText)
    if (!album || !albumPattern.test(album) || !Number.isInteger(seq) || seq < 1) {
        return null
    }
    const size = kind === 'thumb' ? Number(sizeText) : null
    if (kind === 'thumb' && (!Number.isInteger(size) || (size ?? 0) <= 0)) {
        return null
    }
    const expiresAt = Number(parsed.searchParams.get('exp'))
    const signature = parsed.searchParams.get('sig')
    const revParam = parsed.searchParams.get('rev')
    const rev = revParam === null || revParam === '' ? null : revParam
    if (!Number.isFinite(expiresAt) || !signature || expiresAt <= now) {
        return null
    }
    const payload =
        rev === null
            ? `${kind}:${album}:${String(seq)}:${String(size)}:${String(expiresAt)}`
            : `${kind}:${album}:${String(seq)}:${String(size)}:${rev}:${String(expiresAt)}`
    if (!verifyPayload(secret, payload, signature)) {
        return null
    }
    return { kind, albumId: Number(album), seq, size, rev }
}
