import { existsSync, readdirSync, statSync, type Dirent } from 'node:fs'
import { join } from 'node:path'

/**
 * 计算引擎数据默认目录。
 *
 * 正式版放在用户文档下的 `XEonSKY/PictureX`，开发版固定放在仓库根目录的 `.dev/data`，
 * 避免运行时写入源码目录。用户在设置页迁移过数据目录时，调用方仍应以
 * `config.json` 的 `dataDir` 指针为准。
 *
 * 旧目录（`Picture`、带空格的 `Picture X`）由 `legacyEngineDataDirs` 探测后原地接管，
 * 不会搬移或删除。
 *
 * @param documentsDir 系统文档目录
 * @param devRepoRoot 开发模式仓库根（为空表示正式版）
 * @returns 引擎数据默认目录绝对路径
 */
export function defaultEngineDataDir(documentsDir: string, devRepoRoot: string | null): string {
    return devRepoRoot
        ? join(devRepoRoot, '.dev', 'data')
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
 * 判断目录是否含引擎数据库。
 *
 * @param dir 目录路径
 * @returns 存在 `app.db` 时返回 true
 */
function hasEngineDatabase(dir: string): boolean {
    return existsSync(join(dir, 'app.db'))
}

/**
 * 收集需要原地接管的旧版数据目录。
 *
 * 旧版正式版使用 `<文档>/XEonSKY/Picture` 或带空格的 `<文档>/XEonSKY/Picture X`，
 * 再早的布局还可能把引擎数据放在 Electron userData 根或 userData 的某个子目录里。
 * 这里只负责给出候选，
 * 是否接管由 `resolveEngineDataLocation` 结合目录内容决定。
 *
 * 候选只用于启动时探测，函数本身不创建、搬移或删除任何目录。
 *
 * @param documentsDir 系统文档目录
 * @param configDir Electron 数据目录（userData）
 * @returns 按优先级排列的旧目录候选
 */
export function legacyEngineDataDirs(documentsDir: string, configDir: string): string[] {
    const candidates = [
        join(documentsDir, 'XEonSKY', 'Picture X'),
        join(documentsDir, 'XEonSKY', 'Picture'),
        join(documentsDir, 'XEonSKY', 'PictureX'),
    ]
    // 更早的版本把 app.db 直接放在 userData 根；只有确实含数据库时才纳入候选，
    // 避免把 Chromium 会话目录误当成照片数据目录。
    if (hasEngineDatabase(configDir)) {
        candidates.push(configDir)
    }
    let entries: Dirent[]
    try {
        entries = readdirSync(configDir, { withFileTypes: true })
    } catch {
        return candidates
    }
    for (const entry of entries) {
        if (!entry.isDirectory()) {
            continue
        }
        const child = join(configDir, entry.name)
        if (hasEngineDatabase(child)) {
            candidates.push(child)
        }
    }
    return candidates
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
