import { importableMediaKind, type ImportSource } from '@picturex/contracts'
import type { DroppedFiles } from './drop-import'

export type { ImportSource, ImportSourceKind } from '@picturex/contracts'

/**
 * 从路径或文件名里取扩展名。
 *
 * @param path 文件路径或文件名
 * @returns 小写扩展名，不含点；没有扩展名时返回空字符串
 */
export function pathExtension(path: string): string {
    const slash = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
    const name = slash >= 0 ? path.slice(slash + 1) : path
    const dot = name.lastIndexOf('.')
    return dot >= 0 ? name.slice(dot + 1).toLowerCase() : ''
}

/**
 * 判断路径是否指向导入引擎支持的媒体文件。
 *
 * @param path 文件路径
 * @returns 受支持的图片或视频返回 true
 */
export function isImportableMediaPath(path: string): boolean {
    return importableMediaKind(pathExtension(path)) !== null
}

/**
 * 把拖入的文件分类成文件源或目录源。
 *
 * Electron 的目录拖入也会产生 File 对象：目录通常 type 为空且 size 为 0，
 * 因此除媒体扩展名外，再用 type/size 判断用户拖的是文件而不是目录。
 *
 * @param path 真实路径
 * @param file 拖拽产生的文件对象
 * @returns 导入源
 */
export function classifyDroppedSource(path: string, file: File | undefined): ImportSource {
    const media = isImportableMediaPath(path)
    const fileLike = media || (file !== undefined && (file.type !== '' || file.size > 0))
    return { path, kind: fileLike ? 'file' : 'folder' }
}

/**
 * 收集拖入项的真实路径并分类为导入源。
 *
 * @param dataTransfer 拖拽数据
 * @param resolvePath 单个文件的路径解析函数
 * @returns 去重后的导入源与解析失败数量
 */
export function collectDroppedSources(
    dataTransfer: DroppedFiles | null | undefined,
    resolvePath: (file: File) => string | undefined,
): { sources: ImportSource[]; missing: number } {
    const sources: ImportSource[] = []
    const seen = new Set<string>()
    let missing = 0
    const files = dataTransfer?.files
    if (!files) {
        return { sources, missing }
    }
    for (let index = 0; index < files.length; index += 1) {
        const file = files[index]
        if (!file) {
            missing += 1
            continue
        }
        let resolved: string | undefined
        try {
            resolved = resolvePath(file)
        } catch {
            resolved = undefined
        }
        if (!resolved) {
            missing += 1
            continue
        }
        if (seen.has(resolved)) {
            continue
        }
        seen.add(resolved)
        sources.push(classifyDroppedSource(resolved, file))
    }
    return { sources, missing }
}

/**
 * 判断当前是否处于没有本地文件系统选择的 Web 模式。
 *
 * @returns Web 模式返回 true
 */
export function isWebImportUnavailable(): boolean {
    return typeof window !== 'undefined' && window.picturex.platform === 'web'
}
