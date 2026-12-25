import { viewerPathKey } from './viewer-media'

/**
 * 查看器路径来源登记表。
 *
 * 查看器只应打开「用户明确给过」的路径：对话框选择、拖放投放、系统文件关联。
 * 渲染层通过 IPC 提交的路径本身不可信——任意绝对路径都能塞进 `viewer:open-paths`。
 * 主进程在把路径交给渲染层、或从系统事件收到路径时登记一次，IPC 入口据此判断来路。
 *
 * 已实施白名单拦截：只有登记过的路径才会被 `viewerOpenPaths` 放行，
 * 未登记路径一律拒绝（`BAD_REQUEST`）；登记来源覆盖对话框选择、拖放、系统关联与兄弟列表。
 */

/** 登记有效期：用户刚给过的路径在半小时内都算合法来源；每次命中刷新一次。 */
const DEFAULT_TTL_MS = 30 * 60_000

/** 登记项上限：异常流程不得把登记表撑成无界集合。 */
const MAX_ENTRIES = 512

/** 已登记路径键 → 过期时间戳。 */
const knownPaths = new Map<string, number>()

/**
 * 登记一批路径为合法查看来源。
 *
 * @param paths 路径列表
 * @param ttlMs 有效期毫秒
 * @returns 无
 */
export function rememberViewerPaths(paths: readonly string[], ttlMs = DEFAULT_TTL_MS): void {
    const expiresAt = Date.now() + ttlMs
    for (const filePath of paths) {
        if (typeof filePath !== 'string' || filePath.length === 0) {
            continue
        }
        const key = viewerPathKey(filePath)
        knownPaths.delete(key)
        knownPaths.set(key, expiresAt)
    }
    while (knownPaths.size > MAX_ENTRIES) {
        const oldest = knownPaths.keys().next()
        if (oldest.done) {
            break
        }
        knownPaths.delete(oldest.value)
    }
}

/**
 * 判断路径是否来自已登记的合法来源。
 *
 * @param filePath 文件路径
 * @returns 已登记且未过期时为 true
 */
export function isKnownViewerPath(filePath: string): boolean {
    const key = viewerPathKey(filePath)
    const expiresAt = knownPaths.get(key)
    if (expiresAt === undefined) {
        return false
    }
    if (expiresAt <= Date.now()) {
        knownPaths.delete(key)
        return false
    }
    // 滑动窗口：正在使用的路径持续续期，长期不用自然过期。
    knownPaths.set(key, Date.now() + DEFAULT_TTL_MS)
    return true
}

/**
 * 筛出已登记的路径，并返回被拒绝的数量。
 *
 * @param paths 路径列表
 * @returns 已登记的路径
 */
export function pickKnownViewerPaths(paths: readonly string[]): string[] {
    return paths.filter((filePath) => isKnownViewerPath(filePath))
}

/**
 * 清空登记（应用退出时调用）。
 *
 * @returns 无
 */
export function clearViewerPathRegistry(): void {
    knownPaths.clear()
}
