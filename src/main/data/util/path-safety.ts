import { existsSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { isAbsolute, resolve, sep } from 'node:path'

/** 路径包含判定的选项。 */
export interface PathInsideOptions {
    /** 允许目标等于根目录本身，默认 false（只接受严格子路径） */
    readonly allowEqual?: boolean
}

/**
 * 判断目标路径是否位于根目录内。
 *
 * 只做词法归一化，不解析符号链接；需要防符号链接越界时用 {@link resolveInsideRoot}。
 * Windows 下按不区分大小写比较盘符与目录名。
 *
 * @param root 根目录
 * @param target 目标路径
 * @param options 是否允许等于根目录
 * @returns 位于根内返回 true
 */
export function isPathInside(
    root: string,
    target: string,
    options: PathInsideOptions = {},
): boolean {
    const rootPath = resolve(root)
    const targetPath = resolve(target)
    const caseInsensitive = process.platform === 'win32'
    const rootKey = caseInsensitive ? rootPath.toLowerCase() : rootPath
    const targetKey = caseInsensitive ? targetPath.toLowerCase() : targetPath
    if (options.allowEqual === true && targetKey === rootKey) {
        return true
    }
    return targetKey.startsWith(`${rootKey}${sep}`)
}

/**
 * 把媒体根与相对存储键拼成绝对路径，并确保没有越出媒体根。
 *
 * @param mediaRoot 媒体根绝对路径
 * @param storageKey 相对存储键
 * @returns 绝对路径
 * @throws {RangeError} 存储键越界时抛出
 */
export function resolveMediaPath(mediaRoot: string, storageKey: string): string {
    const target = resolve(mediaRoot, storageKey)
    if (!isPathInside(mediaRoot, target)) {
        throw new RangeError('资产存储键越界')
    }
    return target
}

/**
 * 按相册形态解析资产文件路径。
 *
 * 逻辑（散装）相册的存储键本就是文件绝对路径，没有统一媒体根可比；相册包/关联相册则是
 * 相对存储键，必须留在媒体根内。外部相册包的 `storage_key` 原样入库，若不做这层校验，
 * 后台缩略图/分析/打标/索引会解析到媒体根之外（ENG-07）。
 *
 * @param mediaRoot 媒体根绝对路径
 * @param storageKey 存储键
 * @param loose 是否逻辑（散装）相册
 * @returns 资产文件绝对路径
 * @throws {RangeError} 相对存储键越界或散装相册存储键非绝对路径时抛出
 */
export function resolveAlbumAssetPath(
    mediaRoot: string,
    storageKey: string,
    loose: boolean,
    seqHex?: string,
): string {
    if (loose) {
        if (!isAbsolute(storageKey)) {
            throw new RangeError('散装相册存储键必须为绝对路径')
        }
        return resolve(storageKey)
    }
    const filePath = resolveMediaPath(mediaRoot, storageKey)
    if (seqHex === undefined) {
        return filePath
    }
    const flatKey = legacyFlatStorageKey(seqHex, storageKey)
    if (flatKey === null || existsSync(filePath)) {
        return filePath
    }
    const flatPath = resolveMediaPath(mediaRoot, flatKey)
    return existsSync(flatPath) ? flatPath : filePath
}

/**
 * 把历史分片存储键还原为相册根下的扁平键。
 *
 * 仅当 `storage_key` 形如 `media/<两位十六进制>/<文件>` 且分片目录与资产
 * `seq_hex` 末两位一致时返回扁平键；否则返回 null，避免误判用户自己的 media 目录。
 * 用于兼容「内置相册转关联相册」后遗留的分片键与异步扁平化尚未完成的时刻。
 *
 * @param seqHex 资产序号十六进制
 * @param storageKey 当前存储键
 * @returns 扁平存储键；不是历史分片键时为 null
 */
export function legacyFlatStorageKey(seqHex: string, storageKey: string): string | null {
    const normalized = storageKey.replace(/\\/g, '/')
    const match = /^media\/([0-9a-f]{2})\/(.+)$/.exec(normalized)
    if (match === null) {
        return null
    }
    const shard = seqHex.toLowerCase().padStart(8, '0').slice(-2)
    return match[1] === shard ? (match[2] ?? null) : null
}

/**
 * 转义 LIKE 模式中的通配符，使用户输入按字面量匹配。
 *
 * @param value 用户输入
 * @returns 可安全拼进 `%...%` 的字符串
 */
export function escapeLike(value: string): string {
    return value.replace(/[\\%_]/g, (character) => `\\${character}`)
}

/**
 * 把目标路径解析为位于根目录内的真实路径，拒绝符号链接越界。
 *
 * 先分别解析根与目标的真实路径再比较前缀，因此目录内的符号链接不能把读取引到根外；
 * Windows 下按不区分大小写比较盘符与目录名。
 *
 * @param root 根目录
 * @param target 目标路径
 * @returns 位于根内时返回真实路径；否则返回 null
 */
export async function resolveInsideRoot(root: string, target: string): Promise<string | null> {
    try {
        const rootReal = await realpath(root)
        const targetReal = await realpath(target)
        if (!isPathInside(rootReal, targetReal, { allowEqual: true })) {
            return null
        }
        return targetReal
    } catch {
        return null
    }
}
