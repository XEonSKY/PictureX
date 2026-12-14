import { createHash } from 'node:crypto'
import { createReadStream, existsSync, statSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'

/** 模型文件描述。 */
export interface ModelFile {
    /** 文件 ID */
    readonly id: string
    /** 文件名 */
    readonly filename: string
    /** 字节大小 */
    readonly size: number
    /** SHA-256 */
    readonly sha256: string
    /** 下载地址 */
    readonly url: string
    /** Hugging Face 仓库，用于换源重试；本地清单可省略 */
    readonly repo?: string
    /** 仓库内路径，用于换源重试；本地清单可省略 */
    readonly path?: string
}

/** 模型条目。 */
export interface ModelEntry {
    /** 模型 ID */
    readonly id: string
    /** 显示名 */
    readonly name: string
    /** 用途：zero-shot、generative、external、translation */
    readonly kind: 'zero-shot' | 'generative' | 'external' | 'translation'
    /** 版本 */
    readonly version: string
    /** 运行设备 */
    readonly device: 'cpu' | 'gpu' | 'auto'
    /** 文件列表 */
    readonly files: readonly ModelFile[]
}

/** 模型清单。 */
export interface ModelManifest {
    /** 清单版本 */
    readonly version: 2
    /** 模型列表 */
    readonly models: readonly ModelEntry[]
}

/**
 * 读取可选字符串字段。
 *
 * @param value 字段值
 * @returns 非空字符串；无效或缺失时返回 undefined
 */
function optionalText(value: unknown): string | undefined {
    if (typeof value !== 'string') {
        return undefined
    }
    const trimmed = value.trim()
    return trimmed.length > 0 ? trimmed : undefined
}

/** 模型 ID 允许的字符：与目录名共用，不含分隔符。 */
const modelIdPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

/** 文件名单段允许的字符。 */
const fileNameSegment = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

/**
 * 校验模型文件名：允许 `模型目录/文件` 这种两段写法，但禁止越界与绝对路径。
 *
 * @param value 原始文件名
 * @param label 出错时用于定位的字段名
 * @returns 通过校验的文件名
 * @throws {TypeError} 文件名越界或含非法字符时抛出
 */
function requireFileName(value: string, label: string): string {
    const segments = value.split('/')
    const valid =
        segments.length > 0 &&
        segments.every((segment) => fileNameSegment.test(segment)) &&
        !isAbsolute(value) &&
        !value.includes('\\') &&
        value.length <= 256
    if (!valid) {
        throw new TypeError(`${label} 的文件名非法：${value}`)
    }
    return value
}

/**
 * 校验下载地址：只允许 https；本地开发放行 loopback 的 http。
 *
 * @param value 原始地址
 * @param label 出错时用于定位的字段名
 * @returns 通过校验的地址
 * @throws {TypeError} 协议或域名不合法时抛出
 */
function requireDownloadUrl(value: string, label: string): string {
    let parsed: URL
    try {
        parsed = new URL(value)
    } catch {
        throw new TypeError(`${label} 的下载地址非法：${value}`)
    }
    const loopback =
        parsed.hostname === 'localhost' ||
        parsed.hostname === '127.0.0.1' ||
        parsed.hostname === '[::1]'
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
        throw new TypeError(`${label} 的下载地址必须是 https：${value}`)
    }
    return value
}

/**
 * 计算模型文件的绝对路径，并确保没有越出模型根目录。
 *
 * @param root 模型根目录
 * @param filename 清单里的文件名
 * @returns 绝对路径
 * @throws {TypeError} 路径越界时抛出
 */
export function resolveModelFilePath(root: string, filename: string): string {
    const base = resolve(root)
    const target = resolve(base, filename)
    const relativePath = relative(base, target)
    if (relativePath.startsWith('..') || relativePath.startsWith(sep) || isAbsolute(relativePath)) {
        throw new TypeError(`模型文件路径越界：${filename}`)
    }
    return target
}

/**
 * 校验并解析模型清单。
 *
 * 清单可以来自远端或用户可写的本地文件，因此每个字段都按「不可信输入」处理：
 * 文件名不得越界，下载地址只允许 https，摘要必须是 64 位十六进制。
 *
 * @param value 未知输入
 * @returns 清单
 * @throws {TypeError} 结构非法时抛出
 */
export function parseModelManifest(value: unknown): ModelManifest {
    if (typeof value !== 'object' || value === null) {
        throw new TypeError('模型清单必须是对象')
    }
    const record = value as Record<string, unknown>
    if (record.version !== 2 || !Array.isArray(record.models)) {
        throw new TypeError('模型清单版本或结构非法')
    }
    const models: ModelEntry[] = record.models.map((item): ModelEntry => {
        if (typeof item !== 'object' || item === null) {
            throw new TypeError('模型条目非法')
        }
        const entry = item as Record<string, unknown>
        const files = Array.isArray(entry.files) ? entry.files : []
        const kind: ModelEntry['kind'] =
            entry.kind === 'generative' || entry.kind === 'external' || entry.kind === 'translation'
                ? entry.kind
                : 'zero-shot'
        const device: ModelEntry['device'] =
            entry.device === 'cpu' || entry.device === 'gpu' ? entry.device : 'auto'
        const modelId = String(entry.id ?? '')
        if (!modelIdPattern.test(modelId)) {
            throw new TypeError(`模型 ID 非法：${modelId}`)
        }
        return {
            id: modelId,
            name: String(entry.name ?? ''),
            kind,
            version: String(entry.version ?? ''),
            device,
            files: files.map((file) => {
                const item2 = file as Record<string, unknown>
                const repo = optionalText(item2.repo)
                const path = optionalText(item2.path)
                const fileId = String(item2.id ?? '')
                const filename = requireFileName(
                    String(item2.filename ?? ''),
                    `${modelId}/${fileId}`,
                )
                const sha256 = String(item2.sha256 ?? '').toLowerCase()
                if (sha256.length > 0 && !/^[0-9a-f]{64}$/.test(sha256)) {
                    throw new TypeError(`${modelId}/${fileId} 的 SHA-256 非法`)
                }
                const size = Number(item2.size ?? 0)
                if (!Number.isInteger(size) || size < 0) {
                    throw new TypeError(`${modelId}/${fileId} 的文件大小非法`)
                }
                return {
                    id: fileId,
                    filename,
                    size,
                    sha256,
                    url: requireDownloadUrl(String(item2.url ?? ''), `${modelId}/${fileId}`),
                    ...(repo === undefined ? {} : { repo }),
                    ...(path === undefined ? {} : { path }),
                }
            }),
        }
    })
    return { version: 2, models }
}

/**
 * 计算文件 SHA-256。
 *
 * @param path 文件路径
 * @returns 十六进制摘要
 */
export function hashModelFile(path: string): Promise<string> {
    return new Promise((resolve, reject) => {
        const hash = createHash('sha256')
        const stream = createReadStream(path)
        stream.on('data', (chunk) => hash.update(chunk))
        stream.on('error', reject)
        stream.on('end', () => resolve(hash.digest('hex')))
    })
}

/**
 * 校验模型文件大小与 SHA-256。
 *
 * @param path 文件路径
 * @param expectedSha256 期望摘要
 * @param expectedSize 期望大小，省略时只校验摘要
 * @returns 校验结果
 */
export async function verifyModelFile(
    path: string,
    expectedSha256: string,
    expectedSize?: number,
): Promise<boolean> {
    if (!existsSync(path)) {
        return false
    }
    if (expectedSize !== undefined && statSync(path).size !== expectedSize) {
        return false
    }
    return (await hashModelFile(path)) === expectedSha256
}
