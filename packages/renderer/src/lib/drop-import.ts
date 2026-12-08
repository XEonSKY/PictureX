/**
 * 拖拽导入的纯逻辑：从拖拽数据里收集真实路径。
 *
 * 渲染层的 `File` 在沙箱下不带路径，真实路径只能由 preload 的 `webUtils` 解析；
 * 这里把解析函数作为参数注入，便于单独验证去重、缺路径计数与顺序稳定。
 */

/** 拖拽数据中收集路径所需的最小结构。 */
export interface DroppedFiles {
    /** 拖入的文件列表，顺序与资源管理器中的选择顺序一致。 */
    readonly files: ArrayLike<File>
}

/** 拖拽数据中判断内容类型所需的最小结构。 */
export interface DroppedTypes {
    /** 拖拽项类型列表，携带文件时包含 `Files`。 */
    readonly types?: ArrayLike<string>
}

/**
 * 判断拖拽内容是否携带文件。
 *
 * 只有携带文件的拖拽才允许投放；文本、链接等交回浏览器默认行为。
 *
 * @param dataTransfer 拖拽数据
 * @returns 携带文件时返回 true
 */
export function carriesFiles(dataTransfer: DroppedTypes | null | undefined): boolean {
    const types = dataTransfer?.types
    return types ? Array.from(types).includes('Files') : false
}

/**
 * 标记「导入拖放区」的 DOM 属性名。
 *
 * 相册卡片、导入向导等自带文件投放的区域都打上该属性；查看器的整窗拖入层据此让位，
 * 避免两套拖放在同一区域互相抢占（同时弹提示层并另开查看器窗口）。
 */
export const DROP_IMPORT_MARKER = 'data-px-drop-import'

/**
 * 判断拖拽事件的目标是否落在某个导入拖放区内。
 *
 * 导入拖放区自己接管文件投放，查看器的全局拖入层必须在这些区域内让位。
 *
 * @param target 拖拽事件的 `event.target`
 * @returns 目标位于带导入标记的元素内时返回 true
 */
export function isOverDropImportZone(target: EventTarget | null | undefined): boolean {
    return target instanceof Element && target.closest(`[${DROP_IMPORT_MARKER}]`) !== null
}

/**
 * 解析拖入文件的真实路径。
 *
 * 非本地文件（例如浏览器拖出的临时文件）或 preload 不可用时返回 undefined，
 * 不抛异常，调用方统计为缺失即可。
 *
 * @param file 拖拽产生的文件对象
 * @returns 文件绝对路径；无法解析时返回 undefined
 */
export function resolveDroppedPath(file: File): string | undefined {
    try {
        const resolved = window.picturex.app.getPathForFile(file)
        return typeof resolved === 'string' && resolved.length > 0 ? resolved : undefined
    } catch {
        return undefined
    }
}

/**
 * 收集拖入项的真实路径。
 *
 * 目录本身也作为一条路径返回，交给引擎递归扫描，渲染层不展开目录；
 * 重复路径只保留首次出现的位置，解析不到真实路径的项只计入 `missing`。
 *
 * @param dataTransfer 拖拽数据
 * @param resolvePath 单个文件的路径解析函数
 * @returns 去重后的路径列表与解析失败数量
 */
export function collectDroppedPaths(
    dataTransfer: DroppedFiles,
    resolvePath: (file: File) => string | undefined,
): { paths: string[]; missing: number } {
    const paths: string[] = []
    const seen = new Set<string>()
    let missing = 0
    const count = dataTransfer.files.length
    for (let index = 0; index < count; index += 1) {
        const file = dataTransfer.files[index]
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
        paths.push(resolved)
    }
    return { paths, missing }
}
