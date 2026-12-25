import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'

/** 已下载安装包的校验结论。 */
export interface DownloadedPackageVerification {
    /** 安装包 SHA-512（Base64，与 latest.yml 的 `sha512` 同编码） */
    readonly sha512: string
    /** 安装包 SHA-512（小写十六进制，便于用系统工具核对） */
    readonly sha512Hex: string
    /** 安装包字节数 */
    readonly size: number
}

/**
 * 计算下载完成的安装包摘要。
 *
 * 流式读取，不把几百 MB 的安装包读进内存；一次哈希同时给出 Base64 与十六进制，
 * 保证两个表示来自同一次计算。
 *
 * @param path 安装包路径
 * @returns Base64 摘要、十六进制摘要与字节数
 * @throws {Error} 文件不可读时抛出
 */
export async function digestUpdatePackage(path: string): Promise<DownloadedPackageVerification> {
    const hash = createHash('sha512')
    let size = 0
    for await (const chunk of createReadStream(path)) {
        const buffer = chunk as Buffer
        size += buffer.byteLength
        hash.update(buffer)
    }
    const digest = hash.digest()
    return { sha512: digest.toString('base64'), sha512Hex: digest.toString('hex'), size }
}

/**
 * 校验已下载安装包与更新元数据是否一致。
 *
 * 元数据缺失摘要或体积时视为无法证明来源，按失败处理；未配置代码签名时
 * 这是阻止替换发行产物的唯一关卡。摘要接受 Base64（electron-builder 的写法）
 * 与十六进制两种编码，但必须完全相等，不做前缀或截断匹配。
 *
 * @param metadata 更新元数据里的摘要与体积
 * @param actual 安装包实际摘要与体积
 * @returns 是否一致
 */
export function packageMatchesMetadata(
    metadata: { readonly sha512?: unknown; readonly size?: unknown },
    actual: DownloadedPackageVerification,
): boolean {
    const expected = typeof metadata.sha512 === 'string' ? metadata.sha512.trim().toLowerCase() : ''
    if (expected === '') {
        return false
    }
    const matchesDigest =
        expected === actual.sha512.toLowerCase() || expected === actual.sha512Hex.toLowerCase()
    if (!matchesDigest) {
        return false
    }
    const expectedSize = typeof metadata.size === 'number' ? metadata.size : Number(metadata.size)
    return Number.isFinite(expectedSize) && expectedSize > 0 && expectedSize === actual.size
}
