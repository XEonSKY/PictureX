/**
 * 应用路径与启动配置解析。
 *
 * 启动阶段要确定三件事：仓库根（开发态定位资源与数据）、配置目录（config.json 所在）
 * 与引擎数据目录（用户可迁移）。这些判断原先散在入口文件里，入口越滚越大，
 * 这里收成独立模块，入口只负责按顺序调用。
 */
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { app, safeStorage } from 'electron'
import type { NetworkSettings, WindowBehaviorSettings } from '../renderer/contracts'
import { createConfigStore, getConfigStore, setRuntimeLogger } from './service'
import { appConfigPath } from './util/app-config'
import { resolveEngineDataLocation } from './util/data-location'
import { defaultEngineDataDir, legacyEngineDataDirs } from './util/data-dirs'
import { mainLogger } from './util/logger'

/**
 * 从起始目录向上查找仓库根目录。
 *
 * @param start 起始目录
 * @returns 仓库根目录；未找到时返回起始目录
 */
function findRepoRoot(start: string): string {
    let current = start
    for (let depth = 0; depth < 6; depth += 1) {
        // 项目已从 bun 迁移到 npm：用 package-lock.json + package.json 的 name 作为根目录标记（SEC-16）。
        const manifestPath = join(current, 'package.json')
        if (existsSync(join(current, 'package-lock.json')) && existsSync(manifestPath)) {
            try {
                const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
                    name?: unknown
                }
                if (manifest.name === 'picturex') {
                    return current
                }
            } catch {
                // 清单损坏则继续向上找。
            }
        }
        const parent = resolve(current, '..')
        if (parent === current) {
            break
        }
        current = parent
    }
    return start
}

/**
 * 解析开发模式的仓库根目录。
 *
 * @param isDevMode 是否为开发模式
 * @returns 仓库根目录；正式版返回 null
 */
function resolveDevRepoRoot(isDevMode: boolean): string | null {
    if (!isDevMode) {
        return null
    }
    const cached = devRepoRootCache
    if (cached !== undefined) {
        return cached
    }
    const resolved = findRepoRoot(app.getAppPath())
    devRepoRootCache = resolved
    return resolved
}

/** 开发态仓库根缓存：appPath 在进程内不变。 */
let devRepoRootCache: string | null | undefined

/** 已解析的引擎数据目录缓存，避免协议层每次请求都同步探测目录。 */
const engineDataDirCache = new Map<boolean, string>()

/** 凭据密钥解密失败的提示是否已输出，避免每次启动刷屏。 */
let credentialKeyWarningShown = false

/**
 * 归档无法解密的凭据密钥文件。
 *
 * 改名保留现场便于排查；改名失败（文件被占用或权限不足）时直接删除，
 * 否则残留的坏密钥会让下次启动继续解密失败。
 *
 * @param path 密钥文件路径
 * @returns 无
 */
function archiveUnreadableCredentialKey(path: string): void {
    const stamp = new Date().toISOString().replaceAll(':', '-')
    try {
        renameSync(path, `${path}.unreadable-${stamp}`)
    } catch {
        try {
            rmSync(path, { force: true })
        } catch {
            // 归档与删除都失败时保留原文件，下次启动仍会尝试自愈。
        }
    }
}

/**
 * 读取或创建 Pixiv 凭据加密密钥。
 *
 * 密钥本身由 Electron `safeStorage` 用当前系统账户保护后落盘，
 * 引擎进程只通过环境变量拿到解密后的 32 字节，用于 AES-256-GCM 加密 `pixiv.json`。
 * 系统不支持安全存储时返回 null，此时引擎会退回明文并保持 0600 权限。
 *
 * 密钥来自其它设备或其它系统账户时无法解密：此时归档旧密钥并重新生成，
 * 引擎会把解不开的 `pixiv.json` 当作未登录处理，用户重新登录即可恢复。
 *
 * @param dataDir 引擎数据目录
 * @returns base64 编码的 32 字节密钥，或 null（仅系统不支持安全存储时）
 */
export async function resolveCredentialKey(dataDir: string): Promise<string | null> {
    if (!(await safeStorage.isAsyncEncryptionAvailable())) {
        mainLogger.warn(
            '[security] OS secure storage unavailable; Pixiv tokens will be stored in plaintext',
        )
        return null
    }
    const path = join(dataDir, 'credentials.key')
    try {
        if (existsSync(path)) {
            const decrypted = await safeStorage.decryptStringAsync(readFileSync(path))
            if (decrypted.shouldReEncrypt) {
                writeFileSync(path, await safeStorage.encryptStringAsync(decrypted.result), {
                    mode: 0o600,
                })
            }
            return decrypted.result
        }
        const key = randomBytes(32).toString('base64')
        mkdirSync(dataDir, { recursive: true })
        writeFileSync(path, await safeStorage.encryptStringAsync(key), { mode: 0o600 })
        return key
    } catch (error) {
        // 自愈：归档不可读密钥并换一把新密钥，避免每次启动重复解密失败。
        archiveUnreadableCredentialKey(path)
        const key = randomBytes(32).toString('base64')
        try {
            mkdirSync(dataDir, { recursive: true })
            writeFileSync(path, await safeStorage.encryptStringAsync(key), { mode: 0o600 })
        } catch (writeError) {
            if (!credentialKeyWarningShown) {
                credentialKeyWarningShown = true
                mainLogger.warn(
                    '[security] Credential key cannot be decrypted or rebuilt:',
                    writeError,
                )
            }
            return null
        }
        if (!credentialKeyWarningShown) {
            credentialKeyWarningShown = true
            mainLogger.warn(
                '[security] 凭据密钥无法解密（可能来自其它设备或账户），已重新生成，Pixiv 需要重新登录。原因：',
                error,
            )
        }
        return key
    }
}

/**
 * Electron 数据目录：Chromium 会话与配置文件所在位置，用户不可修改。
 *
 * @returns userData 绝对路径
 */
export function resolveConfigDir(): string {
    return app.getPath('userData')
}

/**
 * 解析引擎数据目录。
 *
 * 用户迁移过数据目录时以 `config.json` 的 `dataDir` 指针为准；
 * 指针缺失时优先使用非空的新默认目录（`<文档>/XEonSKY/PictureX`），
 * 否则原地接管旧版 `<文档>/XEonSKY/Picture X`、`<文档>/XEonSKY/Picture` 等旧目录，
 * 并把指针写过去。
 * 开发版固定使用 `<repo>/.dev/data`，不参与旧目录探测。
 *
 * @param isDevMode 是否为开发模式
 * @returns 数据目录绝对路径
 */
export function resolveEngineDataDir(isDevMode: boolean): string {
    const cached = engineDataDirCache.get(isDevMode)
    if (cached !== undefined) {
        return cached
    }
    const userDataDir = app.getPath('userData')
    const documentsDir = app.getPath('documents')
    const devRepoRoot = resolveDevRepoRoot(isDevMode)
    const defaultDir = defaultEngineDataDir(documentsDir, devRepoRoot)
    const legacyDirs = devRepoRoot === null ? legacyEngineDataDirs(documentsDir, userDataDir) : []
    const resolution = resolveEngineDataLocation(userDataDir, defaultDir, legacyDirs)
    if (resolution.source === 'legacy') {
        if (resolution.persisted) {
            mainLogger.warn(
                `[data] 检测到旧版数据目录，已原地接管并写入数据目录指针：${resolution.dir}`,
            )
        } else {
            mainLogger.warn(
                `[data] 检测到旧版数据目录，配置不可写，本次运行直接使用：${resolution.dir}`,
            )
        }
    }
    engineDataDirCache.set(isDevMode, resolution.dir)
    return resolution.dir
}

/**
 * 使引擎数据目录缓存失效（数据目录迁移后调用）。
 *
 * @returns 无
 */
export function invalidateEngineDataDirCache(): void {
    engineDataDirCache.clear()
}

/** 启动阶段需要读取的设置子集。 */
export interface StartupSettings {
    /** 是否启用 GPU 渲染。 */
    readonly hardwareAcceleration: boolean
    /** 是否跟随系统显示缩放。 */
    readonly followSystemScale: boolean
    /** 代理配置 */
    readonly network: NetworkSettings
    /** 启动与窗口行为 */
    readonly window: WindowBehaviorSettings
    /** 界面语言：菜单与托盘据此选文案 */
    readonly language: string
}

/**
 * 读取启动阶段设置；文件缺失或损坏时使用默认值。
 *
 * @returns 启动阶段设置
 */
export function readStartupSettings(): StartupSettings {
    // 启动最早的配置读取就可能告警；先把 runtime 日志接到主进程日志实现。
    setRuntimeLogger(mainLogger)
    const store = getConfigStore(appConfigPath(resolveConfigDir()))
    const modules = store.get('network.proxyModules')
    return {
        hardwareAcceleration: store.get('window.hardwareAcceleration'),
        followSystemScale: store.get('window.followSystemScale'),
        network: {
            proxyMode: store.get('network.proxyMode'),
            proxyProtocol: store.get('network.proxyProtocol'),
            proxyHost: store.get('network.proxyHost'),
            proxyPort: store.get('network.proxyPort'),
            proxyScope: store.get('network.proxyScope'),
            proxyModules: {
                pixiv: modules.pixiv !== false,
                updates: modules.updates !== false,
            },
        },
        window: {
            closeToTray: store.get('window.closeToTray'),
            launchAtLogin: store.get('window.launchAtLogin'),
            startMinimized: store.get('window.startMinimized'),
        },
        language: store.get('appearance.language'),
    }
}

/**
 * 把旧版留在数据目录内的 `config.json` 一次性迁移到统一的 Electron 数据目录配置。
 *
 * 旧版本设置页写 `<dataDir>/config.json`，而主进程启动读取 `<userData>/config.json`，
 * 两份文件会分叉。现在统一由 `PX_CONFIG_DIR` 指向 userData；这里把活动数据目录里的
 * 旧设置合并进目标并保留旧文件备份（改名），避免下次启动再次覆盖新设置。
 *
 * @param dataDir 当前解析出的引擎数据目录
 * @returns 无
 */
export function migrateLegacySettingsConfig(dataDir: string): void {
    const targetPath = appConfigPath(resolveConfigDir())
    const legacyPath = join(dataDir, 'config.json')
    if (resolve(legacyPath) === resolve(targetPath) || !existsSync(legacyPath)) {
        return
    }
    try {
        // 损坏的旧文件不迁移，避免把默认值覆盖到目标配置上。
        const raw: unknown = JSON.parse(readFileSync(legacyPath, 'utf8'))
        if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
            return
        }
        const legacy = createConfigStore({ filePath: legacyPath }).snapshot()
        const target = getConfigStore(targetPath)
        target.replace(legacy)
        target.flushSync()
        const stamp = new Date().toISOString().replaceAll(':', '-')
        try {
            renameSync(legacyPath, `${legacyPath}.migrated-${stamp}`)
        } catch {
            // 旧文件无法改名时保留原样；本次已合并，不阻断启动。
        }
        mainLogger.info(`[config] migrated legacy dataDir setting to unified config: ${targetPath}`)
    } catch (error) {
        mainLogger.warn(
            '[config] failed to migrate legacy dataDir setting, keeping existing config: ',
            error,
        )
    }
}
