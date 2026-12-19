import { describe, expect, it } from 'vitest'
import { signFileUrl, verifyFileUrl } from '../../../src/renderer/contracts/file-url.ts'

const secret = 'file-secret'
const filePath = 'C:\\Pictures\\示例 图片.png'

describe('本地文件 URL 签名', () => {
    it('生成并校验文件 URL', () => {
        const url = signFileUrl(secret, filePath, 1000, 100)
        expect(url.startsWith('pxfile://local/file?')).toBe(true)
        expect(verifyFileUrl(secret, url, 200)).toBe(filePath)
    })

    it('拒绝篡改、过期与非法协议', () => {
        const url = signFileUrl(secret, filePath, 1000, 100)
        expect(verifyFileUrl(secret, url.replace('sig=', 'sig=00'), 200)).toBeNull()
        expect(verifyFileUrl('other-secret', url, 200)).toBeNull()
        expect(verifyFileUrl(secret, url, 2000)).toBeNull()
        expect(verifyFileUrl(secret, 'https://example.com/x', 100)).toBeNull()
        expect(verifyFileUrl(secret, 'pxfile://other/file', 100)).toBeNull()
    })

    it('路径为空时拒绝生成', () => {
        expect(() => signFileUrl(secret, '   ')).toThrow(RangeError)
    })
})
