import { existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 计算引擎数据默认目录。
 *
 * 正式版放在用户文档下的 `XEonSKY/PictureX`，开发版固定放在仓库根目录的 `.agents/data`，
 * 避免运行时写入源码目录。用户在设置页迁移过数据目录时，调用方仍应以
 * `config.json` 的 `dataDir` 指针为准。
 *
 * @param documentsDir 系统文档目录
 * @param devRepoRoot 开发模式仓库根（为空表示正式版）
 * @returns 引擎数据默认目录绝对路径
 */
export function defaultEngineDataDir(documentsDir: string, devRepoRoot: string | null): string {
    return devRepoRoot
        ? join(devRepoRoot, '.agents/data')
        : join(documentsDir, 'XEonSKY', 'PictureX')
}

/**
 * 判断目录是否已有内容。
 *
 * @param dir 目录路径
 * @returns 目录存在且至少含一个条目时返回 true
 */
export function directoryHasEntries(dir: string): boolean {
    try {
        return statSync(dir).isDirectory() && readdirSync(dir).length > 0
    } catch {
        return false
    }
}

/**
 * 判断目录是否含 Chromium 会话标记。
 *
 * 命中 `Network/Cookies`、`Local Storage`、`Local State` 任一即视为浏览器配置文件，
 * 这类目录不能整体搬移，迁移时必须拒绝。
 *
 * @param dir 待检查的目录
 * @returns 含 Chromium 会话标记时返回 true
 */
export function looksLikeChromiumProfile(dir: string): boolean {
    return (
        existsSync(join(dir, 'Network', 'Cookies')) ||
        existsSync(join(dir, 'Local Storage')) ||
        existsSync(join(dir, 'Local State'))
    )
}
