import { createHmac, timingSafeEqual } from 'node:crypto'

/**
 * HMAC-SHA256 签名与校验。
 *
 * 媒体、缓存与文件三类签名 URL 共用同一套算法；此前每个文件各写一份 `sign()`，
 * 改动算法时容易漏改一处。这里只保留一份实现。
 */

/**
 * 计算 HMAC-SHA256 签名。
 *
 * @param secret 共享密钥
 * @param payload 待签名文本
 * @returns 小写十六进制签名
 */
export function signPayload(secret: string, payload: string): string {
    return createHmac('sha256', secret).update(payload).digest('hex')
}

/**
 * 以时间恒定方式校验签名。
 *
 * 快速拒绝长度不符或非十六进制输入，避免把畸形签名交给 `timingSafeEqual`。
 *
 * @param secret 共享密钥
 * @param payload 已拼好的待签名文本
 * @param signature 待校验的签名
 * @returns 是否匹配
 */
export function verifyPayload(secret: string, payload: string, signature: string): boolean {
    if (signature.length !== 64 || !/^[0-9a-f]+$/i.test(signature)) {
        return false
    }
    const expected = signPayload(secret, payload)
    return timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(expected, 'hex'))
}
