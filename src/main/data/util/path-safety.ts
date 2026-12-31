import { realpath } from 'node:fs/promises'
import { isAbsolute, resolve, sep } from 'node:path'

/** 路径包含判定的选项。 */
export interface PathInsideOptions {
    /** 允许目标等于根目录本身，默认 false（只接受严格子路径） */
    readonly allowEqual?: boolean
}

/** 路径比较键 LRU：Windows 下大小写/分隔符归一化是热路径重复字符串工作。 */
const compareKeyCache = new Map<string, { value: string; caseInsensitive: boolean }>()
const compareKeyCacheLimit = 4096

/**
 * 生成用于路径包含比较的规范键，带有限 LRU 缓存。
 *
 * Windows 下不区分大小写；非 Windows 保留大小写。缓存同时记录分支，
 * 保证测试显式切换平台策略时不会复用错误键。
 *
 * @param value 路径
 * @param caseInsensitive 是否大小写不敏感；默认按当前平台
 * @returns 规范比较键
 */
export function normalizePathForCompare(
    value: string,
    caseInsensitive: boolean = process.platform === 'win32',
): string {
    const key = `${caseInsensitive ? '1' : '0'}:${value}`
    const cached = compareKeyCache.get(key)
    if (cached !== undefined && cached.caseInsensitive === caseInsensitive) {
        // LRU：命中后移动到队尾。
        compareKeyCache.delete(key)
        compareKeyCache.set(key, cached)
        return cached.value
    }
    const resolved = resolve(value)
    const normalized = caseInsensitive ? resolved.toLowerCase() : resolved
    if (compareKeyCache.size >= compareKeyCacheLimit) {
        const oldest = compareKeyCache.keys().next().value
        if (oldest !== undefined) {
            compareKeyCache.delete(oldest)
        }
    }
    compareKeyCache.set(key, { value: normalized, caseInsensitive })
    return normalized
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
    const caseInsensitive = process.platform === 'win32'
    const rootKey = normalizePathForCompare(root, caseInsensitive)
    const targetKey = normalizePathForCompare(target, caseInsensitive)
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
        throw new RangeError('文件存储键越界')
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
): string {
    if (loose) {
        if (!isAbsolute(storageKey)) {
            throw new RangeError('散装相册存储键必须为绝对路径')
        }
        return resolve(storageKey)
    }
    return resolveMediaPath(mediaRoot, storageKey)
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
