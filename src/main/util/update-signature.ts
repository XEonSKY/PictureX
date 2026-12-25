/**
 * 更新包的私有签名信任。
 *
 * 默认 electron-updater 只在 Windows 证书链完全可信（Status=Valid）时接受更新，
 * 自签证书会因为根证书不受系统信任而返回 UnknownError。对于「私有签名」发行版，
 * 这里改为把更新包的签名固定到当前应用自身的签名证书：只要更新包 Authenticode
 * 签名完整、证书在有效期内且指纹与当前应用完全一致就放行，无需把证书装进系统信任库。
 */
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import type { VerifyUpdateCodeSignature } from 'electron-updater'

/** 单个文件的 Authenticode 签名信息。 */
export interface AuthenticodeSignatureInfo {
    /** 签名状态：Valid / UnknownError / HashMismatch / NotSigned 等。 */
    readonly status: string
    /** 状态说明（含本地化错误原因）。 */
    readonly statusMessage: string
    /** 签名证书 Subject。 */
    readonly subject: string
    /** 签名证书指纹（十六进制，统一大写无空格）。 */
    readonly thumbprint: string
    /** 证书生效时间（ISO 8601）。 */
    readonly notBefore: string
    /** 证书失效时间（ISO 8601）。 */
    readonly notAfter: string
    /** 证书链是否仅因根证书不受信任而失败（由 X509Chain 结构化状态判断，不依赖本地化文案）。 */
    readonly untrustedRoot?: boolean
}

/** 读取指定文件签名信息的函数。 */
export type SignatureReader = (filePath: string) => Promise<AuthenticodeSignatureInfo | null>

/** 私有签名信任安装结果。 */
export interface PrivateTrustInstallation {
    /** 是否已安装自定义验签函数。 */
    readonly installed: boolean
}

/**
 * 把 Windows Get-AuthenticodeSignature 的状态码或名称归一为状态名。
 *
 * @param value 原始状态值
 * @returns 状态名；无法识别时返回空串
 */
function normalizeStatus(value: unknown): string {
    if (typeof value === 'number') {
        return (
            [
                'Valid',
                'UnknownError',
                'NotSigned',
                'HashMismatch',
                'NotTrusted',
                'NotSupportedFileFormat',
                'Incompatible',
            ][value] ?? ''
        )
    }
    return typeof value === 'string' ? value.trim() : ''
}

/**
 * 从 PowerShell 输出或对象解析签名信息。
 *
 * @param input JSON 文本或已解析对象
 * @returns 签名信息；无法解析时返回 null
 */
export function parseAuthenticodeSignature(input: unknown): AuthenticodeSignatureInfo | null {
    let data: unknown = input
    if (typeof input === 'string') {
        try {
            data = JSON.parse(input.replace(/^\uFEFF/, '').trim())
        } catch {
            return null
        }
    }
    if (data === null || typeof data !== 'object' || Array.isArray(data)) {
        return null
    }
    const raw = data as Record<string, unknown>
    const cert =
        raw['SignerCertificate'] !== null && typeof raw['SignerCertificate'] === 'object'
            ? (raw['SignerCertificate'] as Record<string, unknown>)
            : {}
    const pick = (...keys: string[]): string => {
        for (const key of keys) {
            const value = raw[key]
            if (typeof value === 'string') {
                return value
            }
            if (typeof value === 'number') {
                return String(value)
            }
        }
        return ''
    }
    const status = normalizeStatus(raw['Status'] ?? raw['status'])
    if (status === '') {
        return null
    }
    const nested = (key: string): string => {
        const value = cert[key]
        return typeof value === 'string' ? value : ''
    }
    const thumbprint = pick('Thumbprint', 'thumbprint') || nested('Thumbprint')
    return {
        status,
        statusMessage: pick('StatusMessage', 'statusMessage') || nested('StatusMessage'),
        subject: pick('Subject', 'subject') || nested('Subject'),
        thumbprint: thumbprint.replace(/\s+/g, '').toUpperCase(),
        notBefore: pick('NotBefore', 'notBefore') || nested('NotBefore'),
        notAfter: pick('NotAfter', 'notAfter') || nested('NotAfter'),
        ...(raw['UntrustedRoot'] === true || raw['untrustedRoot'] === true
            ? { untrustedRoot: true }
            : {}),
    }
}

/**
 * 判断签名状态是否只是「证书链不受系统信任」。
 *
 * 自签证书在未安装根证书时就是这一状态；内容被改则会是 HashMismatch，
 * 不会命中这里。
 *
 * @param info 签名信息
 * @returns 证书链不受信任时返回 true
 */
export function isUntrustedChain(info: AuthenticodeSignatureInfo): boolean {
    if (info.status.toLowerCase() !== 'unknownerror') {
        return false
    }
    // 优先使用 X509Chain 的结构化 UntrustedRoot 标志：不依赖系统语言。
    if (info.untrustedRoot === true) {
        return true
    }
    if (info.untrustedRoot === false) {
        return false
    }
    // 兼容旧版读取结果（未提供结构化标志）：才退回状态文案兜底。
    return (
        info.untrustedRoot === undefined &&
        /not trusted|untrusted|trusted root|root certificate|certificate chain|根证书|不受信任|证书链/i.test(
            info.statusMessage,
        )
    )
}

/**
 * 判断签名是否可信或仅是证书链不受系统信任。
 *
 * @param info 签名信息
 * @returns 受系统信任或为自签链时返回 true
 */
export function isTrustedOrPrivateChain(info: AuthenticodeSignatureInfo): boolean {
    return info.status.toLowerCase() === 'valid' || isUntrustedChain(info)
}

/**
 * 判断签名密码学完整且签名证书在有效期内。
 *
 * 接受系统完全信任的 Valid，以及仅缺少根信任的自签证书 UnknownError；
 * HashMismatch、NotSigned、过期/未生效证书、非证书链类 UnknownError 一律拒绝。
 *
 * @param info 签名信息
 * @param now 当前时间戳（毫秒）
 * @returns 密码学有效时返回 true
 */
export function isCryptographicallyValid(
    info: AuthenticodeSignatureInfo | null,
    now: number = Date.now(),
): boolean {
    if (!info || info.thumbprint === '' || !isTrustedOrPrivateChain(info)) {
        return false
    }
    const notBefore = Date.parse(info.notBefore)
    const notAfter = Date.parse(info.notAfter)
    if (!Number.isFinite(notBefore) || !Number.isFinite(notAfter)) {
        return false
    }
    return now >= notBefore && now <= notAfter
}

/**
 * 解析 DN 为大小写不敏感的键值对。
 *
 * @param dn 可分辨名称
 * @returns 属性映射
 */
function parseDn(dn: string): Map<string, string> {
    const pairs = new Map<string, string>()
    for (const part of dn.split(',')) {
        const index = part.indexOf('=')
        if (index <= 0) {
            continue
        }
        const key = part.slice(0, index).trim().toUpperCase()
        const value = part.slice(index + 1).trim()
        if (key !== '' && value !== '') {
            pairs.set(key, value)
        }
    }
    return pairs
}

/**
 * 判断签名证书 Subject 是否匹配发布者名称。
 *
 * 与 electron-updater 默认口径一致：完整 DN 比较所有属性，仅 CN 时比较 CN。
 *
 * @param subject 证书 Subject
 * @param publisherName 发布者名称（CN 或完整 DN）
 * @returns 匹配时返回 true
 */
export function matchesPublisher(subject: string, publisherName: string): boolean {
    const actual = parseDn(subject)
    if (publisherName.includes('=')) {
        const expected = parseDn(publisherName)
        if (expected.size === 0) {
            return false
        }
        for (const [key, value] of expected) {
            if ((actual.get(key) ?? '').toLowerCase() !== value.toLowerCase()) {
                return false
            }
        }
        return true
    }
    return (actual.get('CN') ?? '').toLowerCase() === publisherName.trim().toLowerCase()
}

/** 校验自签更新包时的选项。 */
export interface PinnedUpdateVerifierOptions {
    /** 当前应用可执行文件路径。 */
    readonly currentExecutable: string
    /** 自定义签名读取器（测试注入）。 */
    readonly readSignature?: SignatureReader
    /** 当前时间读取器（测试注入）。 */
    readonly now?: () => number
    /** 已读取的当前应用签名；省略时首次校验懒加载。 */
    readonly currentSignature?: AuthenticodeSignatureInfo | null
}

/**
 * 创建固定到当前应用签名证书的更新验签函数。
 *
 * - 当前应用使用真实可信证书：按 electron-updater 默认口径校验更新包的发布者；
 * - 当前应用使用自签私有证书：要求更新包签名完整且证书指纹与当前应用一致；
 * - 当前应用未签名：返回 null，沿用现有的摘要与体积校验。
 *
 * @param options 验签选项
 * @returns electron-updater 的 verifyUpdateCodeSignature 函数
 */
export function createPinnedUpdateVerifier(
    options: PinnedUpdateVerifierOptions,
): VerifyUpdateCodeSignature {
    const read = options.readSignature ?? readAuthenticodeSignature
    const now = options.now ?? Date.now
    let currentPromise: Promise<AuthenticodeSignatureInfo | null> | null = null
    const currentInfo = (): Promise<AuthenticodeSignatureInfo | null> => {
        if (options.currentSignature !== undefined) {
            return Promise.resolve(options.currentSignature)
        }
        currentPromise ??= read(options.currentExecutable)
        return currentPromise
    }

    return async (publisherNames: string[], filePath: string): Promise<string | null> => {
        const current = await currentInfo()
        if (!current || current.thumbprint === '') {
            // 当前应用未签名：保持既有「仅摘要与体积校验」的更新策略。
            return null
        }
        const candidate = await read(filePath)
        if (!candidate) {
            return '更新包没有可读取的 Authenticode 签名'
        }
        if (!isCryptographicallyValid(candidate, now())) {
            return `更新包签名无效：${candidate.status}`
        }
        if (isUntrustedChain(current)) {
            // 私有签名：不依赖系统根证书，只信任与当前应用相同的那张自签证书。
            if (candidate.thumbprint !== current.thumbprint) {
                return '更新包签名证书与当前应用不一致'
            }
            if (
                publisherNames.length > 0 &&
                !publisherNames.some((name) => matchesPublisher(candidate.subject, name))
            ) {
                return '更新包发布者与配置不匹配'
            }
            return null
        }
        if (current.status.toLowerCase() === 'valid') {
            if (candidate.status.toLowerCase() !== 'valid') {
                return '更新包签名证书不受系统信任'
            }
            if (
                publisherNames.length > 0 &&
                !publisherNames.some((name) => matchesPublisher(candidate.subject, name))
            ) {
                return '更新包发布者与配置不匹配'
            }
            return null
        }
        // 当前应用签名状态不可判定时保留默认信任口径，不额外放宽。
        return '当前应用签名状态无效，无法校验更新包'
    }
}

/**
 * PowerShell 可执行文件路径。
 *
 * @returns Windows PowerShell 绝对路径
 */
function powershellPath(): string {
    const root = process.env['SystemRoot'] ?? process.env['WINDIR'] ?? 'C:\\Windows'
    return join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

/**
 * 用 PowerShell 读取指定文件的 Authenticode 签名信息。
 *
 * @param filePath 目标文件
 * @returns 签名信息；读取失败时返回 null
 */
const readAuthenticodeSignature: SignatureReader = async (
    filePath: string,
): Promise<AuthenticodeSignatureInfo | null> => {
    if (process.platform !== 'win32') {
        return null
    }
    const escaped = filePath.replace(/'/g, "''")
    const command = [
        '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
        `$sig = Get-AuthenticodeSignature -LiteralPath '${escaped}'`,
        '$cert = $sig.SignerCertificate',
        '$subject = ""',
        '$thumbprint = ""',
        '$notBefore = ""',
        '$notAfter = ""',
        '$untrustedRoot = $false',
        'if ($cert) {',
        '  $subject = [string]$cert.Subject',
        '  $thumbprint = [string]$cert.Thumbprint',
        '  $notBefore = $cert.NotBefore.ToString("o")',
        '  $notAfter = $cert.NotAfter.ToString("o")',
        '  try {',
        '    $chain = New-Object System.Security.Cryptography.X509Certificates.X509Chain',
        '    $chain.ChainPolicy.RevocationMode = [System.Security.Cryptography.X509Certificates.X509RevocationMode]::NoCheck',
        '    [void]$chain.Build($cert)',
        '    $untrustedFlags = [System.Security.Cryptography.X509Certificates.X509ChainStatusFlags]::UntrustedRoot -bor [System.Security.Cryptography.X509Certificates.X509ChainStatusFlags]::PartialChain',
        '    foreach ($element in $chain.ChainElements) {',
        '      foreach ($status in $element.ChainElementStatus) {',
        '        if (($status.Status -band $untrustedFlags) -ne 0) { $untrustedRoot = $true }',
        '      }',
        '    }',
        '  } catch { $untrustedRoot = $false }',
        '}',
        '[pscustomobject]@{',
        '  Status = [string]$sig.Status',
        '  StatusMessage = [string]$sig.StatusMessage',
        '  Subject = $subject',
        '  Thumbprint = $thumbprint',
        '  NotBefore = $notBefore',
        '  NotAfter = $notAfter',
        '  UntrustedRoot = $untrustedRoot',
        '} | ConvertTo-Json -Compress',
    ].join('\n')
    return new Promise((resolve) => {
        execFile(
            powershellPath(),
            ['-NoProfile', '-NonInteractive', '-InputFormat', 'None', '-Command', command],
            {
                encoding: 'utf8',
                timeout: 20_000,
                windowsHide: true,
                env: { ...process.env, PSModulePath: '' },
            },
            (error, stdout) => {
                // 仅在进程错误/非零退出时失败：PowerShell 偶尔在 stderr 输出警告，
                // 只要 stdout 是合法签名 JSON 就应继续解析。
                if (error) {
                    resolve(null)
                    return
                }
                resolve(parseAuthenticodeSignature(stdout))
            },
        )
    })
}

/** 更新器上可替换的验签函数集合。 */
interface VerifiableUpdater {
    verifyUpdateCodeSignature?: unknown
}

/**
 * 同步为 Windows 更新器安装私有签名验签函数。
 *
 * 验签函数本身在下载完成校验时才懒读取当前应用签名，因此这里不阻塞启动；
 * 只有 Windows 且更新器暴露 verifyUpdateCodeSignature 访问器时才安装。
 *
 * @param updater electron-updater 实例
 * @param options 可选覆盖（测试注入）
 * @returns 是否已安装
 */
export function installPrivateTrustVerifier(
    updater: unknown,
    options: {
        readonly executablePath?: string
        readonly readSignature?: SignatureReader
        readonly now?: () => number
    } = {},
): PrivateTrustInstallation {
    if (process.platform !== 'win32') {
        return { installed: false }
    }
    if (updater === null || typeof updater !== 'object') {
        return { installed: false }
    }
    if (!('verifyUpdateCodeSignature' in updater)) {
        return { installed: false }
    }
    const target = updater as VerifiableUpdater
    const verifier = createPinnedUpdateVerifier({
        currentExecutable: options.executablePath ?? process.execPath,
        ...(options.readSignature ? { readSignature: options.readSignature } : {}),
        ...(options.now ? { now: options.now } : {}),
    })
    try {
        target.verifyUpdateCodeSignature = verifier
    } catch {
        return { installed: false }
    }
    return { installed: target.verifyUpdateCodeSignature === verifier }
}

/**
 * 检测当前应用是否已配置可用的发布者签名（真实证书或自签私有证书）。
 *
 * @param options 可选覆盖（测试注入）
 * @returns 当前应用带可用签名时返回 true
 */
export async function detectCurrentAppSignature(
    options: {
        readonly executablePath?: string
        readonly readSignature?: SignatureReader
        readonly now?: () => number
    } = {},
): Promise<boolean> {
    const read = options.readSignature ?? readAuthenticodeSignature
    const info = await read(options.executablePath ?? process.execPath)
    if (!info || !isTrustedOrPrivateChain(info)) {
        return false
    }
    return isCryptographicallyValid(info, (options.now ?? Date.now)())
}
