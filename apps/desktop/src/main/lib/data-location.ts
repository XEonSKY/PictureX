import { existsSync, mkdirSync } from 'node:fs'
import { mainLogger } from './logger'
import { resolve } from 'node:path'
import { readAppConfig, writeAppConfigDataDir } from './app-config'
import { directoryHasEntries } from './data-dirs'

/** 迁移目标目录的问题。 */
export type DataDirTargetProblem = 'empty-path' | 'same-dir' | 'not-empty' | 'not-writable'

/**
 * 规整用户输入的目录路径。
 *
 * @param value 原始输入
 * @returns 解析后的绝对路径；空白输入返回 null
 */
export function normalizeDataDir(value: string): string | null {
    const trimmed = value.trim()
    if (trimmed.length === 0) {
        return null
    }
    return resolve(trimmed)
}

/**
 * 比较两个路径是否指向同一目录。
 *
 * Windows 上盘符与路径大小写不敏感，统一转小写后再比较。
 *
 * @param a 第一个路径
 * @param b 第二个路径
 * @param platform 目标平台，缺省使用当前平台
 * @returns 指向同一目录时返回 true
 */
export function isSameDataDir(
    a: string,
    b: string,
    platform: NodeJS.Platform = process.platform,
): boolean {
    const left = resolve(a)
    const right = resolve(b)
    return platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
}

/**
 * 校验数据目录迁移目标。
 *
 * 目标必须有效、与当前不同、为空（或不存在）且可写，避免覆盖已有数据或写到自己身上。
 *
 * @param currentDir 当前数据目录
 * @param targetDir 目标目录
 * @param state 目标目录现场状态（是否已有内容、是否可写）
 * @returns 问题类型；合法返回 null
 */
export function validateDataDirTarget(
    currentDir: string,
    targetDir: string,
    state: { readonly hasEntries: boolean; readonly writable: boolean },
): DataDirTargetProblem | null {
    const normalized = normalizeDataDir(targetDir)
    if (!normalized) {
        return 'empty-path'
    }
    if (isSameDataDir(currentDir, normalized)) {
        return 'same-dir'
    }
    if (state.hasEntries) {
        return 'not-empty'
    }
    if (!state.writable) {
        return 'not-writable'
    }
    return null
}

/**
 * 读取数据目录指针。
 *
 * 指针保存在 `config.json` 的 `dataDir` 字段；缺失、损坏或未设置时返回 null，
 * 调用方回退到默认目录。
 *
 * @param configDir Electron 数据目录
 * @returns 指针中的绝对路径；不存在返回 null
 */
export function readDataLocation(configDir: string): string | null {
    return normalizeDataDir(readAppConfig(configDir).dataDir ?? '')
}

/**
 * 写入数据目录指针。
 *
 * 只修改 `config.json` 的 `dataDir` 字段，保留 `version` 与 `settings`。
 *
 * @param configDir Electron 数据目录
 * @param dataDir 数据目录绝对路径
 * @returns 无
 * @throws {Error} 目录不可写或改名失败时抛出
 */
export function writeDataLocation(configDir: string, dataDir: string): void {
    const normalized = normalizeDataDir(dataDir)
    if (!normalized) {
        throw new Error('数据目录不能为空')
    }
    writeAppConfigDataDir(configDir, normalized)
}

/**
 * 删除数据目录指针，回到默认目录。
 *
 * @param configDir Electron 数据目录
 * @returns 无
 */
export function removeDataLocation(configDir: string): void {
    try {
        writeAppConfigDataDir(configDir, null)
    } catch {
        // 配置不可写时保持原样，下次启动仍指向旧位置
    }
}

/**
 * 把数据目录指针恢复为迁移前的快照。
 *
 * 迁移失败回滚时使用：快照存在则按原值写回，快照为空则清除指针。
 *
 * @param configDir Electron 数据目录
 * @param previous 迁移前的指针值；null 表示迁移前没有指针
 * @returns 无
 */
export function restoreDataLocation(configDir: string, previous: string | null): void {
    if (previous) {
        writeDataLocation(configDir, previous)
        return
    }
    removeDataLocation(configDir)
}

/**
 * 解析引擎数据目录。
 *
 * 指针存在时以指针为准，缺失或损坏时回退到默认目录。
 *
 * @param configDir Electron 数据目录
 * @param defaultDir 默认数据目录
 * @returns 数据目录绝对路径
 */
export function resolveDataDir(configDir: string, defaultDir: string): string {
    return readDataLocation(configDir) ?? defaultDir
}

/** 数据目录解析来源。 */
type DataDirResolutionSource = 'pointer' | 'default' | 'legacy'

/** 数据目录解析结果。 */
export interface DataDirResolution {
    /** 实际使用的数据目录绝对路径 */
    readonly dir: string
    /** 路径来源：已迁移指针、新默认目录或旧目录原地接管 */
    readonly source: DataDirResolutionSource
    /** 是否已把旧目录写入 `config.json` 的 `dataDir` 指针 */
    readonly persisted: boolean
}

/**
 * 解析启动时的数据目录，并兼容旧版目录。
 *
 * 优先级：
 * 1. `config.json` 里已有的 `dataDir` 指针；
 * 2. 新默认目录存在且非空；
 * 3. 旧版目录（旧 `Picture`、`PictureX`、旧 userData 含 `app.db` 的目录）
 *    中存在内容的一个，原地接管并写回指针，不搬移、不删除旧数据；
 * 4. 都不满足时使用新默认目录，必要时创建它。
 *
 * 指针写入失败（例如配置目录只读）时仍返回旧目录，让本次运行照常使用，
 * 下次启动会再次尝试接管。
 *
 * @param configDir Electron 数据目录
 * @param defaultDir 新默认数据目录
 * @param legacyCandidates 旧版数据目录候选
 * @returns 数据目录解析结果
 */
export function resolveEngineDataLocation(
    configDir: string,
    defaultDir: string,
    legacyCandidates: readonly string[] = [],
): DataDirResolution {
    const pointer = readDataLocation(configDir)
    if (pointer) {
        return { dir: pointer, source: 'pointer', persisted: false }
    }
    if (directoryHasEntries(defaultDir)) {
        return { dir: defaultDir, source: 'default', persisted: false }
    }
    const seen: string[] = []
    for (const candidate of legacyCandidates) {
        const normalized = normalizeDataDir(candidate)
        if (
            !normalized ||
            isSameDataDir(normalized, defaultDir) ||
            seen.some((existing) => isSameDataDir(existing, normalized)) ||
            !directoryHasEntries(normalized)
        ) {
            continue
        }
        seen.push(normalized)
        try {
            writeDataLocation(configDir, normalized)
            return { dir: normalized, source: 'legacy', persisted: true }
        } catch (error) {
            mainLogger.warn(
                '[data] Failed to write legacy data directory pointer; using the old directory for this run:',
                error,
            )
            return { dir: normalized, source: 'legacy', persisted: false }
        }
    }
    if (!existsSync(defaultDir)) {
        try {
            mkdirSync(defaultDir, { recursive: true })
        } catch (error) {
            mainLogger.warn('[data] Failed to create default data directory:', error)
        }
    }
    return { dir: defaultDir, source: 'default', persisted: false }
}
