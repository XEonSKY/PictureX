import { readdirSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { basename, dirname, extname, join, resolve, win32 } from 'node:path'
import {
    previewableMediaKind,
    type ViewerMedia,
    type ViewerMediaKind,
} from '../../renderer/contracts'

/** 拖拽投放的目标窗口类型。 */
export type ViewerDropTarget = 'main' | 'viewer'

/** 拖拽投放的路由结果：主窗口各开一窗，查看器窗口替换当前媒体。 */
export type ViewerDropRoute = 'new-windows' | 'replace-current'

/**
 * 按扩展名判断媒体类型。
 *
 * @param filePath 文件路径
 * @returns 图片返回 image，视频返回 video，其它返回 null
 */
export function viewerMediaKindOf(filePath: string): ViewerMediaKind | null {
    // 能力表只看「Chromium 能否直接渲染」，查看器不再单独维护一份扩展名清单。
    return previewableMediaKind(extname(filePath))
}

/**
 * 判断路径是否为查看器可展示的媒体文件。
 *
 * 只看扩展名，是否需要额外校验文件存在由调用方负责。
 *
 * @param filePath 文件路径
 * @returns 可展示时返回 true
 */
export function isViewerMediaPath(filePath: string): boolean {
    return viewerMediaKindOf(filePath) !== null
}

/**
 * 判断是否为 Windows 风格绝对路径（盘符或 UNC）。
 *
 * 跨平台测试/转发可能收到 Windows 路径，按 Windows 规则归一化而不是交给 POSIX resolve。
 *
 * @param filePath 文件路径
 * @returns 是 Windows 风格绝对路径时为 true
 */
function isWindowsAbsolutePath(filePath: string): boolean {
    return /^[a-zA-Z]:[\\/]/.test(filePath) || filePath.startsWith('\\\\')
}

/**
 * 生成用于窗口去重的路径键。
 *
 * Windows 路径（无论当前宿主平台）统一用 win32.resolve 并折叠大小写；
 * POSIX 路径保留大小写；相对路径先解析为绝对路径再比较。
 *
 * @param filePath 文件路径
 * @returns 去重键
 */
export function viewerPathKey(filePath: string): string {
    if (isWindowsAbsolutePath(filePath)) {
        return win32.resolve(filePath).toLowerCase()
    }
    const absolute = resolve(filePath)
    return process.platform === 'win32' ? absolute.toLowerCase() : absolute
}

/**
 * 从路径取文件名，同时兼容 Windows 与 POSIX 分隔符。
 *
 * @param filePath 文件路径
 * @returns 文件名
 */
function baseNameOf(filePath: string): string {
    return basename(filePath.replaceAll('\\', '/').replace(/\/+$/, ''))
}

/**
 * 判断两个路径是否指向同一个媒体文件。
 *
 * @param left 第一个路径
 * @param right 第二个路径
 * @returns 指向同一文件时返回 true
 */
export function isSameViewerPath(left: string, right: string): boolean {
    return viewerPathKey(left) === viewerPathKey(right)
}

/**
 * 从命令行参数中提取全部媒体文件路径。
 *
 * 用于单实例转发与冷启动：一次性取出所有媒体参数，不再只取第一个。
 * 以连字符开头的开关参数一律忽略，结果按出现顺序去重。
 *
 * @param argv 命令行参数
 * @returns 媒体文件路径列表
 */
export function parseMediaPaths(argv: readonly string[]): string[] {
    const seen = new Set<string>()
    const paths: string[] = []
    for (const argument of argv) {
        if (argument.startsWith('-')) {
            continue
        }
        if (!isViewerMediaPath(argument) || seen.has(argument)) {
            continue
        }
        seen.add(argument)
        paths.push(argument)
    }
    return paths
}

/**
 * 判断冷启动是否应只打开独立查看器窗口。
 *
 * 从文件资源管理器按文件关联启动时，命令行（Windows/Linux）或 ready 前积压的
 * open-file（macOS）已携带媒体路径；此时不创建主窗口，只打开查看器。
 * 冒烟模式仍需主窗口；没有媒体路径时正常启动主窗口。
 *
 * @param mediaPaths 启动时收集到的媒体路径
 * @param isSmokeMode 是否冒烟模式
 * @returns 跳过主窗口创建时为 true
 */
export function shouldStartWithViewerOnly(
    mediaPaths: readonly string[],
    isSmokeMode: boolean,
): boolean {
    return !isSmokeMode && mediaPaths.length > 0
}

/**
 * 计算拖拽投放的路由。
 *
 * 主窗口不显示媒体，投放的文件一律各开一个查看器窗口；
 * 查看器窗口内则用投放的第一个文件替换当前媒体。
 *
 * @param dropTarget 投放目标窗口类型
 * @returns 路由结果
 */
export function resolveDropRoute(dropTarget: ViewerDropTarget): ViewerDropRoute {
    return dropTarget === 'main' ? 'new-windows' : 'replace-current'
}

/**
 * 构造窗口要展示的媒体。
 *
 * 媒体类型由扩展名推导；非媒体扩展名返回 null，由调用方忽略。
 *
 * @param options 路径、预览地址与文件名
 * @returns 媒体；扩展名不受支持时返回 null
 */
export function createViewerMedia(options: {
    readonly path: string
    readonly url: string
    readonly name?: string
}): ViewerMedia | null {
    const kind = viewerMediaKindOf(options.path)
    if (!kind) {
        return null
    }
    return {
        path: options.path,
        url: options.url,
        name: options.name ?? baseNameOf(options.path),
        kind,
    }
}

/**
 * 按自然序比较媒体文件名。
 *
 * 与资源管理器一致：`2.png` 排在 `10.png` 前面，大小写不敏感。
 *
 * @param left 左侧文件名
 * @param right 右侧文件名
 * @returns 比较结果
 */
export function compareMediaNames(left: string, right: string): number {
    return left.localeCompare(right, undefined, { numeric: true, sensitivity: 'base' })
}

/**
 * 列出与给定文件同目录、同类型的媒体文件。
 *
 * 即独立查看器翻页的兄弟列表：按文件名自然序，包含当前文件本身；
 * 目录读取失败时只返回当前文件，翻页退化为单张浏览。
 *
 * @param filePath 当前媒体文件绝对路径
 * @returns 兄弟媒体绝对路径列表
 */
export function siblingMediaPaths(filePath: string): string[] {
    const kind = viewerMediaKindOf(filePath)
    if (!kind) {
        return []
    }
    try {
        const dir = dirname(filePath)
        const names = readdirSync(dir).filter((name) => viewerMediaKindOf(name) === kind)
        names.sort(compareMediaNames)
        return names.map((name) => join(dir, name))
    } catch {
        return [resolve(filePath)]
    }
}

/** 目录名清单快照：短 TTL 内对同一目录的多次翻页复用，避免逐次同步 readdir 阻塞主进程。 */
const directorySnapshotTtlMs = 5_000
const directorySnapshots = new Map<string, { names: string[]; expiresAt: number }>()
/** 快照条目上限，超出按插入序淘汰，防止长时间浏览大量目录累积。 */
const directorySnapshotLimit = 64

/**
 * 读取一个目录的文件名清单（异步、带短 TTL 快照缓存）。
 *
 * 连续翻页同一相册目录时命中缓存，只对首次真正 readdir；失败返回 null 由调用方退化处理。
 *
 * @param dir 目录绝对路径
 * @returns 文件名列表；读取失败返回 null
 */
async function readDirectoryNames(dir: string): Promise<string[] | null> {
    const now = Date.now()
    const cached = directorySnapshots.get(dir)
    if (cached && cached.expiresAt > now) {
        return cached.names
    }
    try {
        const names = await readdir(dir)
        if (directorySnapshots.size >= directorySnapshotLimit) {
            const oldest = directorySnapshots.keys().next().value
            if (oldest !== undefined) {
                directorySnapshots.delete(oldest)
            }
        }
        directorySnapshots.set(dir, { names, expiresAt: now + directorySnapshotTtlMs })
        return names
    } catch {
        return null
    }
}

/**
 * 异步列出与给定文件同目录、同类型的媒体文件。
 *
 * 与 {@link siblingMediaPaths} 同语义，但走 `fs.promises.readdir` + 目录快照缓存，不阻塞主进程
 * 事件循环（网络盘/大目录上同步 readdir 会卡住窗口）。目录不可读时退化为仅当前文件。
 *
 * @param filePath 当前媒体文件绝对路径
 * @returns 兄弟媒体绝对路径列表
 */
export async function siblingMediaPathsAsync(filePath: string): Promise<string[]> {
    const kind = viewerMediaKindOf(filePath)
    if (!kind) {
        return []
    }
    const dir = dirname(filePath)
    const names = await readDirectoryNames(dir)
    if (names === null) {
        return [resolve(filePath)]
    }
    const matched = names.filter((name) => viewerMediaKindOf(name) === kind)
    matched.sort(compareMediaNames)
    return matched.map((name) => join(dir, name))
}
