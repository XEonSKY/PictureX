import { realpath } from 'node:fs/promises'
import { sep } from 'node:path'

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
        const lowerRoot = process.platform === 'win32' ? rootReal.toLowerCase() : rootReal
        const lowerTarget = process.platform === 'win32' ? targetReal.toLowerCase() : targetReal
        const prefix = lowerRoot.endsWith(sep) ? lowerRoot : `${lowerRoot}${sep}`
        if (lowerTarget !== lowerRoot && !lowerTarget.startsWith(prefix)) {
            return null
        }
        return targetReal
    } catch {
        return null
    }
}
