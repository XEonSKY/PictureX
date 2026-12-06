/**
 * 路径是否位于网络文件系统。
 *
 * 只做路径形态判断：Windows UNC 前缀（`\\server\share`）与 POSIX 的 `//host/share`。
 * 盘符映射的网络盘无法从路径识别，调用方需要更精确的判断时应改用 IO 探测结果。
 *
 * @param path 绝对路径
 * @returns 是否为网络路径
 */
export function isNetworkPath(path: string): boolean {
    return path.startsWith('\\\\') || path.startsWith('//')
}
