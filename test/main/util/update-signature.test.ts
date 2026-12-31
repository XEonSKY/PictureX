import { describe, expect, it, vi } from 'vitest'
import {
    createPinnedUpdateVerifier,
    detectCurrentAppSignature,
    installPrivateTrustVerifier,
    isCryptographicallyValid,
    isTrustedOrPrivateChain,
    isUntrustedChain,
    matchesPublisher,
    parseAuthenticodeSignature,
    type AuthenticodeSignatureInfo,
} from '../../../src/main/util/update-signature'

const NOW = Date.parse('2026-12-18T12:00:00.000Z')
const VALID_CERT = {
    notBefore: '2026-01-01T00:00:00.000Z',
    notAfter: '2029-01-01T00:00:00.000Z',
}

/** 构造测试签名信息。 */
function info(overrides: Partial<AuthenticodeSignatureInfo> = {}): AuthenticodeSignatureInfo {
    return {
        status: 'UnknownError',
        untrustedRoot: true,
        statusMessage:
            'A certificate chain processed, but terminated in a root certificate which is not trusted by the trust provider.',
        subject: 'CN=XEonSKY',
        thumbprint: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
        ...VALID_CERT,
        ...overrides,
    }
}

describe('parseAuthenticodeSignature', () => {
    it('解析 PowerShell JSON 并归一化指纹', () => {
        const parsed = parseAuthenticodeSignature(
            JSON.stringify({
                Status: 'UnknownError',
                StatusMessage: 'untrusted root',
                Subject: 'CN=XEonSKY',
                Thumbprint: 'aa bb cc',
                NotBefore: VALID_CERT.notBefore,
                NotAfter: VALID_CERT.notAfter,
            }),
        )
        expect(parsed).toEqual({
            status: 'UnknownError',
            statusMessage: 'untrusted root',
            subject: 'CN=XEonSKY',
            thumbprint: 'AABBCC',
            notBefore: VALID_CERT.notBefore,
            notAfter: VALID_CERT.notAfter,
        })
    })

    it('兼容数字状态与嵌套证书，畸形输入返回 null', () => {
        const parsed = parseAuthenticodeSignature({
            Status: 0,
            StatusMessage: '',
            SignerCertificate: {
                Subject: 'CN=XEonSKY',
                Thumbprint: 'abc',
                NotBefore: VALID_CERT.notBefore,
                NotAfter: VALID_CERT.notAfter,
            },
        })
        expect(parsed?.status).toBe('Valid')
        expect(parsed?.thumbprint).toBe('ABC')
        expect(parseAuthenticodeSignature('not-json')).toBeNull()
        expect(parseAuthenticodeSignature('[]')).toBeNull()
        expect(parseAuthenticodeSignature({})).toBeNull()
    })
})

describe('签名状态判定', () => {
    it('只把缺少根信任的 UnknownError 归为自签链', () => {
        expect(isUntrustedChain(info())).toBe(true)
        // 只认真实结构化标志，不再根据状态文案猜测。
        expect(
            isUntrustedChain(
                info({
                    untrustedRoot: undefined,
                    statusMessage: '处理证书链，但是在不受信任提供程序信任的根证书中终止。',
                }),
            ),
        ).toBe(false)
        expect(isUntrustedChain(info({ status: 'HashMismatch' }))).toBe(false)
        expect(isUntrustedChain(info({ untrustedRoot: false, statusMessage: '哈希不匹配' }))).toBe(
            false,
        )
        expect(isTrustedOrPrivateChain(info({ status: 'Valid' }))).toBe(true)
    })

    it('密码学有效性拒绝篡改、未签名与过期证书', () => {
        expect(isCryptographicallyValid(info(), NOW)).toBe(true)
        expect(isCryptographicallyValid(info({ status: 'Valid' }), NOW)).toBe(true)
        expect(isCryptographicallyValid(info({ status: 'HashMismatch' }), NOW)).toBe(false)
        expect(isCryptographicallyValid(info({ status: 'NotSigned' }), NOW)).toBe(false)
        expect(isCryptographicallyValid(info({ notAfter: '2026-01-02T00:00:00.000Z' }), NOW)).toBe(
            false,
        )
        expect(isCryptographicallyValid(info({ notBefore: '2027-01-01T00:00:00.000Z' }), NOW)).toBe(
            false,
        )
        expect(isCryptographicallyValid(info({ thumbprint: '' }), NOW)).toBe(false)
        expect(isCryptographicallyValid(null, NOW)).toBe(false)
    })

    it('发布者匹配支持 CN 与完整 DN', () => {
        expect(matchesPublisher('CN=XEonSKY', 'XEonSKY')).toBe(true)
        expect(matchesPublisher('CN=XEonSKY', 'CN=XEONSKY')).toBe(true)
        expect(matchesPublisher('CN=XEonSKY, O=Other', 'Other')).toBe(false)
        expect(matchesPublisher('CN=XEonSKY, O=PictureX', 'CN=XEonSKY, O=PictureX')).toBe(true)
        expect(matchesPublisher('CN=XEonSKY, O=PictureX', 'CN=XEonSKY, O=Other')).toBe(false)
    })
})

describe('createPinnedUpdateVerifier', () => {
    it('自签当前应用：更新包签名完整且证书指纹一致才放行', async () => {
        const current = info({ thumbprint: 'AAAA' })
        const candidates = new Map<string, AuthenticodeSignatureInfo | null>([
            ['same', info({ thumbprint: 'AAAA' })],
            ['other', info({ thumbprint: 'BBBB' })],
            ['tampered', info({ thumbprint: 'AAAA', status: 'HashMismatch' })],
            ['expired', info({ thumbprint: 'AAAA', notAfter: '2026-01-01T00:00:00.000Z' })],
            ['none', null],
        ])
        const verifier = createPinnedUpdateVerifier({
            currentExecutable: 'current.exe',
            now: () => NOW,
            currentSignature: current,
            readSignature: async (path) => candidates.get(path) ?? null,
        })
        expect(await verifier(['XEonSKY'], 'same')).toBeNull()
        expect(await verifier(['XEonSKY'], 'other')).toContain('不一致')
        expect(await verifier(['XEonSKY'], 'tampered')).toContain('无效')
        expect(await verifier(['XEonSKY'], 'expired')).toContain('无效')
        expect(await verifier(['XEonSKY'], 'none')).not.toBeNull()
        expect(await verifier(['Other'], 'same')).toContain('发布者')
    })

    it('当前应用使用可信证书时沿用发布者与信任链校验', async () => {
        const current = info({ status: 'Valid', thumbprint: 'CCCC' })
        const candidates = new Map<string, AuthenticodeSignatureInfo | null>([
            ['valid', info({ status: 'Valid', thumbprint: 'DDDD' })],
            ['self', info({ status: 'UnknownError', thumbprint: 'CCCC' })],
            ['other', info({ status: 'Valid', thumbprint: 'DDDD', subject: 'CN=Other' })],
        ])
        const verifier = createPinnedUpdateVerifier({
            currentExecutable: 'current.exe',
            now: () => NOW,
            currentSignature: current,
            readSignature: async (path) => candidates.get(path) ?? null,
        })
        expect(await verifier(['XEonSKY'], 'valid')).toBeNull()
        expect(await verifier(['XEonSKY'], 'self')).not.toBeNull()
        expect(await verifier(['XEonSKY'], 'other')).not.toBeNull()
    })

    it('当前应用未签名时退回摘要校验（返回 null）', async () => {
        const verifier = createPinnedUpdateVerifier({
            currentExecutable: 'current.exe',
            currentSignature: null,
            readSignature: async () => null,
        })
        expect(await verifier(['XEonSKY'], 'anything')).toBeNull()
    })

    it('懒读取当前应用签名并缓存', async () => {
        const read = vi.fn(async (path: string) =>
            path === 'current.exe' ? info({ thumbprint: 'AAAA' }) : info({ thumbprint: 'AAAA' }),
        )
        const verifier = createPinnedUpdateVerifier({
            currentExecutable: 'current.exe',
            now: () => NOW,
            readSignature: read,
        })
        expect(await verifier(['XEonSKY'], 'update-1.exe')).toBeNull()
        expect(await verifier(['XEonSKY'], 'update-2.exe')).toBeNull()
        expect(read.mock.calls.filter(([path]) => path === 'current.exe')).toHaveLength(1)
    })
})

describe('检测与安装', () => {
    it('只有受信任或自签链且在有效期内的当前应用签名才算已配置', async () => {
        expect(
            await detectCurrentAppSignature({
                now: () => NOW,
                readSignature: async () => info(),
            }),
        ).toBe(true)
        expect(
            await detectCurrentAppSignature({
                now: () => NOW,
                readSignature: async () => info({ status: 'NotSigned' }),
            }),
        ).toBe(false)
        expect(
            await detectCurrentAppSignature({
                now: () => NOW,
                readSignature: async () => info({ notAfter: '2026-01-01T00:00:00.000Z' }),
            }),
        ).toBe(false)
    })

    it('Windows 上替换更新器的验签函数；非 Windows 或未暴露访问器时不安装', () => {
        const updater: { verifyUpdateCodeSignature?: unknown } = {
            verifyUpdateCodeSignature: null,
        }
        const result = installPrivateTrustVerifier(updater, {
            executablePath: 'current.exe',
            now: () => NOW,
            readSignature: async () => info(),
        })
        expect(result.installed).toBe(process.platform === 'win32')
        if (process.platform === 'win32') {
            expect(typeof updater.verifyUpdateCodeSignature).toBe('function')
        }
        const plain = {}
        expect(
            installPrivateTrustVerifier(plain, { readSignature: async () => info() }).installed,
        ).toBe(false)
    })
})
