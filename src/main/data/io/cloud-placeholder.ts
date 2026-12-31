/**
 * 云盘占位文件（OneDrive / iCloud Drive 等按需下载文件）识别。
 *
 * 目的是在扫描/自动分析前跳过仍停留在云端的占位文件，避免读取触发整盘下载。
 * Node 标准库不暴露 Win32 文件属性（`FILE_ATTRIBUTE_OFFLINE` / `RECALL_ON_OPEN` /
 * `RECALL_ON_DATA_ACCESS`），因此识别能力做成可注入探测器：宿主或原生辅助模块
 * 提供文件属性读取后即可生效；没有探测器时保守判定为「非占位」，绝不跳过真实本地文件。
 */

/** Win32 文件属性位：离线/按需访问占位（不透明/云文件占位）。 */
export const FILE_ATTRIBUTE_OFFLINE = 0x1000
/** Win32 文件属性位：打开时从云端召回内容。 */
export const FILE_ATTRIBUTE_RECALL_ON_OPEN = 0x40000
/** Win32 文件属性位：访问数据时从云端召回内容（OneDrive 占位常见标记）。 */
export const FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS = 0x400000

/** 命中任一属性位即视为云盘占位文件。 */
const cloudPlaceholderMask =
    FILE_ATTRIBUTE_OFFLINE | FILE_ATTRIBUTE_RECALL_ON_OPEN | FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS

/**
 * 判断 Win32 文件属性是否表示云盘占位文件。
 *
 * @param attributes Win32 文件属性位掩码
 * @returns 是否为占位文件
 */
export function isCloudPlaceholderAttributes(attributes: number): boolean {
    if (!Number.isFinite(attributes) || attributes <= 0) {
        return false
    }
    return (Math.trunc(attributes) & cloudPlaceholderMask) !== 0
}

/**
 * 文件属性探测器：返回该文件的 Win32 属性位掩码。
 *
 * 返回 null 表示当前平台/实现无法读取属性，调用方按「非占位」保守处理。
 * 抛出异常表示探测过程失败，由调用方决定是否中止扫描。
 */
export type FileAttributeDetector = (path: string) => Promise<number | null> | number | null

/** 云盘占位识别选项。 */
export interface CloudPlaceholderOptions {
    /** 可注入文件属性探测器；省略时使用默认安全实现（无法读取，一律判定为非占位） */
    readonly detector?: FileAttributeDetector
}

/** 默认安全实现：Node 标准库读不到 Win32 文件属性，返回 null 而不是猜测。 */
const defaultDetector: FileAttributeDetector = () => null

/**
 * 创建云盘占位识别器，供扫描/自动分析入口注入使用。
 *
 * @param options 探测器选项
 * @returns 识别器
 */
export function createCloudPlaceholderFilter(options: CloudPlaceholderOptions = {}): {
    readonly isCloudPlaceholder: (path: string) => Promise<boolean>
} {
    const detector = options.detector ?? defaultDetector
    return {
        isCloudPlaceholder: async (path: string): Promise<boolean> => {
            const attributes = await detector(path)
            return attributes === null ? false : isCloudPlaceholderAttributes(attributes)
        },
    }
}
