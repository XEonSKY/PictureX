import { randomBytes } from 'node:crypto'
import {
    copyFileSync,
    existsSync,
    mkdirSync,
    readFileSync,
    renameSync,
    writeFileSync,
} from 'node:fs'
import {
    mkdir as mkdirAsync,
    readFile as readFileAsync,
    rm as rmAsync,
    writeFile as writeFileAsync,
} from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { parseSettings, settingsSchema, type Settings } from '../../../renderer/contracts'
import { withConfigFileLock } from './file-lock'
import {
    configGroupNames,
    configGroups,
    configKeyToPath,
    configPathToKey,
    type ConfigGroup,
    type ConfigPath,
    type GroupSettingsKey,
    type ValueOfPath,
} from './groups'
import { runtimeLogger } from '../logger'

/** 当前配置文件结构版本；不兼容的旧配置直接回落默认值。 */
export const configVersion = 0

/** 配置文件内容。 */
export interface ConfigFileContent {
    /** 结构版本 */
    readonly version: number
    /** 数据目录指针；null 表示使用默认目录 */
    readonly dataDir: string | null
    /** 扁平设置快照 */
    readonly settings: Settings
}

/** 配置存储创建参数。 */
export interface ConfigStoreOptions {
    /** `config.json` 绝对路径 */
    readonly filePath: string
}

/** 配置变更监听器。 */
export type ConfigChangeListener = (settings: Settings, changed: readonly ConfigPath[]) => void

/** 默认设置。 */
const defaultSettings: Settings = settingsSchema.parse({})

/** 进程内配置存储缓存，键为解析后的绝对路径。 */
const stores = new Map<string, ConfigStore>()

/**
 * 读取磁盘上的配置文件。
 *
 * 文件缺失或损坏时返回默认值；损坏或字段非法的文件会先备份再回退。
 *
 * @param filePath `config.json` 绝对路径
 * @returns 配置文件内容
 */
export function readConfigFile(filePath: string): ConfigFileContent {
    const store = createConfigStore({ filePath })
    return {
        version: store.version,
        dataDir: store.dataDir,
        settings: store.snapshot(),
    }
}

/**
 * 只写入数据目录指针，保留磁盘上的其余字段。
 *
 * 主进程切换数据目录时走这里：它只关心指针，不应该用自己那份（可能过期的）
 * 设置快照覆盖内核刚保存的配置。
 *
 * @param filePath `config.json` 绝对路径
 * @param dataDir 数据目录绝对路径；null 表示回到默认目录
 * @returns 无
 * @throws {TypeError} 指针类型非法时抛出
 */
export function writeConfigDataDir(filePath: string, dataDir: string | null): void {
    if (dataDir !== null && typeof dataDir !== 'string') {
        throw new TypeError('数据目录指针必须是字符串或 null')
    }
    const store = getConfigStore(filePath)
    store.setDataDir(dataDir)
    store.flushSync()
}

/**
 * 创建配置存储。
 *
 * 不进入进程缓存，适合一次性读取或测试。
 *
 * @param options 创建参数
 * @returns 配置存储
 */
export function createConfigStore(options: ConfigStoreOptions): ConfigStore {
    return new ConfigStore(options)
}

/**
 * 获取进程内共享的配置存储。
 *
 * 同一路径只会读取一次磁盘；写入后缓存同步更新。
 *
 * @param filePath `config.json` 绝对路径
 * @returns 配置存储
 */
export function getConfigStore(filePath: string): ConfigStore {
    const key = resolve(filePath)
    const existing = stores.get(key)
    if (existing) {
        return existing
    }
    const store = new ConfigStore({ filePath: key })
    stores.set(key, store)
    return store
}

/**
 * 清除配置存储缓存。
 *
 * @param filePath 指定路径时只清除该路径；省略时清除全部
 * @returns 无
 */
export function clearConfigStoreCache(filePath?: string): void {
    if (filePath === undefined) {
        flushConfigStores()
        stores.clear()
        return
    }
    const key = resolve(filePath)
    stores.get(key)?.flushSync()
    stores.delete(key)
}

/** 立即冲刷所有缓存的配置存储：退出、切换数据目录或进程重启前调用，避免丢失合并窗口内的写入。 */
export function flushConfigStores(): void {
    for (const store of stores.values()) {
        store.flushSync()
    }
}

/**
 * 分组配置存储。
 *
 * 磁盘结构按功能分组，运行时通过 `get('pixiv.connection')` 形式的点路径读写，
 * 对外仍以扁平 `Settings` 快照提供给 IPC 与表单。
 */
export class ConfigStore {
    /** `config.json` 绝对路径。 */
    readonly filePath: string

    private versionValue = configVersion
    private dataDirValue: string | null = null
    /** 数据目录指针是否被本进程改动；未改动时写盘沿用磁盘值，避免回退别的进程刚写入的指针。 */
    private dataDirDirty = false
    private settingsValue: Settings = structuredClone(defaultSettings)
    private readonly listeners = new Set<ConfigChangeListener>()
    /** 合并窗口内待写盘的变更字段。 */
    private pendingChanged = new Set<ConfigPath>()
    /** 合并写定时器。 */
    private flushTimer: ReturnType<typeof setTimeout> | null = null
    /** 内存变更代次：每次 queuePersist 递增，异步写盘只在代次未变时提交。 */
    private generation = 0
    /** 正在进行的异步写盘；串行化同一 store 的多次保存。 */
    private persistInFlight: Promise<void> | null = null

    /**
     * 创建配置存储并立即读取磁盘。
     *
     * @param options 创建参数
     */
    constructor(options: ConfigStoreOptions) {
        this.filePath = resolve(options.filePath)
        this.load()
    }

    /** 配置文件结构版本。 */
    get version(): number {
        return this.versionValue
    }

    /** 数据目录指针；null 表示使用默认目录。 */
    get dataDir(): string | null {
        return this.dataDirValue
    }

    /**
     * 读取扁平设置快照。
     *
     * @returns 设置副本
     */
    snapshot(): Settings {
        return structuredClone(this.settingsValue)
    }

    /**
     * 按点路径读取配置。
     *
     * @param path 形如 `pixiv.connection` 的点路径
     * @returns 配置值
     * @throws {TypeError} 路径不存在时抛出
     */
    get<P extends ConfigPath>(path: P): ValueOfPath<P> {
        const key = configPathToKey[path]
        if (key === undefined) {
            throw new TypeError(`未知配置路径：${path}`)
        }
        return this.settingsValue[key] as ValueOfPath<P>
    }

    /**
     * 按点路径写入单个配置并落盘。
     *
     * @param path 形如 `pixiv.connection` 的点路径
     * @param value 新值
     * @returns 无
     * @throws {TypeError} 路径或取值非法时抛出
     */
    set<P extends ConfigPath>(path: P, value: ValueOfPath<P>): void {
        const key = configPathToKey[path]
        if (key === undefined) {
            throw new TypeError(`未知配置路径：${path}`)
        }
        validateField(key, value)
        ;(this.settingsValue as Record<string, unknown>)[key] = value
        this.queuePersist([path])
    }

    /**
     * 立即把合并窗口内的变更写盘。
     *
     * 多个同步 set/patch 调用会被合并为一次落盘；退出、显式写入或测试同步读取磁盘前调用。
     *
     * @returns 无
     */
    flushSync(): void {
        if (this.flushTimer !== null) {
            clearTimeout(this.flushTimer)
            this.flushTimer = null
        }
        if (this.pendingChanged.size === 0 && !this.dataDirDirty) {
            return
        }
        const changed = [...this.pendingChanged]
        this.pendingChanged.clear()
        try {
            this.persist(changed)
        } catch (error) {
            // 写盘失败保留待写标记，下次 flush/退出前继续重试，不能丢更新。
            for (const path of changed) {
                this.pendingChanged.add(path)
            }
            throw error
        }
    }

    /**
     * 异步冲刷当前配置的合并写入。
     *
     * 临时文件写入走异步 fs；跨进程锁与字段级合并只在提交前极短的临界区内同步执行，
     * 因此后台去抖保存不会长时间阻塞主线程，同时保持与其它进程的字段级合并语义。
     *
     * @returns 写盘完成时 resolve
     */
    async flush(): Promise<void> {
        if (this.flushTimer !== null) {
            clearTimeout(this.flushTimer)
            this.flushTimer = null
        }
        if (this.persistInFlight !== null) {
            // 前一次异步写盘失败由它的调用方处理；本次继续尝试冲刷剩余待写字段。
            await this.persistInFlight.catch(() => undefined)
        }
        while (this.pendingChanged.size > 0 || this.dataDirDirty) {
            const gen = this.generation
            const changed = [...this.pendingChanged]
            const dataDirDirty = this.dataDirDirty
            const changedKeys = new Set<keyof Settings>(
                changed.map((path) => configPathToKey[path] as keyof Settings),
            )
            const task = this.persistAsync(changed, gen, changedKeys, dataDirDirty)
            this.persistInFlight = task
            try {
                await task
            } finally {
                if (this.persistInFlight === task) {
                    this.persistInFlight = null
                }
            }
            if (this.generation === gen) {
                break
            }
        }
    }

    /**
     * 按分组批量写入配置。
     *
     * @param group 分组名
     * @param values 分组内字段补丁
     * @returns 无
     * @throws {TypeError} 字段或取值非法时抛出
     */
    patch<G extends ConfigGroup>(
        group: G,
        values: Partial<Pick<Settings, GroupSettingsKey<G>>>,
    ): void {
        const fields = configGroups[group] as Record<string, keyof Settings>
        const changed: ConfigPath[] = []
        for (const [field, key] of Object.entries(fields)) {
            if (!Object.hasOwn(values, field)) {
                continue
            }
            const value = (values as Record<string, unknown>)[field]
            validateField(key, value)
            ;(this.settingsValue as Record<string, unknown>)[key] = value
            changed.push(`${group}.${field}` as ConfigPath)
        }
        if (changed.length > 0) {
            this.queuePersist(changed)
        }
    }

    /**
     * 用完整扁平设置替换当前配置并落盘。
     *
     * @param settings 完整设置
     * @returns 写入后的设置
     * @throws {TypeError} 设置非法时抛出
     */
    replace(settings: Settings): Settings {
        const parsed = settingsSchema.safeParse(settings)
        if (!parsed.success) {
            const issue = parsed.error.issues[0]
            throw new TypeError(
                `配置项非法：${issue?.path.join('.') ?? '未知'} ${issue?.message ?? ''}`,
            )
        }
        // 只把真正变化的字段标记为已改动：其它字段保留磁盘上的最新值，
        // 这样两个进程各自保存设置时不会互相回退对方刚写的项。
        const changed = Object.keys(configKeyToPath).filter(
            (key) =>
                !isDeepStrictEqual(
                    (this.settingsValue as Record<string, unknown>)[key],
                    (parsed.data as Record<string, unknown>)[key],
                ),
        ) as (keyof Settings)[]
        this.settingsValue = structuredClone(parsed.data)
        if (changed.length > 0 || this.dataDirDirty) {
            this.queuePersist(changed.map((key) => configKeyToPath[key] as ConfigPath))
        }
        return this.snapshot()
    }

    /**
     * 同时替换数据目录指针与设置。
     *
     * @param input 数据目录与设置
     * @returns 无
     * @throws {TypeError} 设置非法时抛出
     */
    replaceAll(input: { dataDir: string | null; settings: Settings }): void {
        this.dataDirValue = input.dataDir
        this.dataDirDirty = true
        this.replace(input.settings)
    }

    /**
     * 更新数据目录指针并落盘。
     *
     * @param dataDir 数据目录绝对路径；null 表示使用默认目录
     * @returns 无
     */
    setDataDir(dataDir: string | null): void {
        this.dataDirValue = dataDir
        this.dataDirDirty = true
        this.queuePersist([])
    }

    /**
     * 订阅配置变更。
     *
     * @param listener 变更回调
     * @returns 取消订阅函数
     */
    subscribe(listener: ConfigChangeListener): () => void {
        this.listeners.add(listener)
        return () => {
            this.listeners.delete(listener)
        }
    }

    /**
     * 重新从磁盘加载配置。
     *
     * @returns 无
     */
    reload(): void {
        this.flushSync()
        this.load()
    }

    /** 从磁盘读取配置。 */
    private load(): void {
        this.versionValue = configVersion
        this.dataDirValue = null
        this.settingsValue = structuredClone(defaultSettings)
        if (!existsSync(this.filePath)) {
            return
        }
        let raw: unknown
        try {
            raw = JSON.parse(readFileSync(this.filePath, 'utf8'))
        } catch (error) {
            this.backup('corrupt')
            raw = this.readBackup()
            if (raw === undefined) {
                runtimeLogger.warn('Config file corrupted; falling back to defaults', { error })
                return
            }
            runtimeLogger.warn('Config file corrupted; recovered from .bak backup', { error })
        }
        if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
            this.backup('corrupt')
            raw = this.readBackup()
            if (raw === undefined) {
                return
            }
        }
        const record = raw as Record<string, unknown>
        if (record['version'] !== configVersion) {
            this.backup('incompatible')
            runtimeLogger.warn('Config file version mismatch; backed up and reset to defaults')
            return
        }
        this.dataDirValue = typeof record['dataDir'] === 'string' ? record['dataDir'] : null
        const parsed = parseSettings(flattenRecord(record))
        if (parsed.issues.length > 0) {
            this.backup('invalid')
            runtimeLogger.warn('Some config fields invalid; fell back per field', {
                issues: parsed.issues,
            })
        }
        this.settingsValue = parsed.settings
    }

    /**
     * 把变更加入合并窗口并通知订阅者。
     *
     * 订阅者仍同步收到最新内存快照；磁盘写入延迟到短定时器统一合并，
     * 避免连续保存多个设置项时反复读锁/合并/原子改名。
     *
     * @param changed 本次变更的点路径
     * @returns 无
     */
    private queuePersist(changed: readonly ConfigPath[]): void {
        this.generation += 1
        for (const path of changed) {
            this.pendingChanged.add(path)
        }
        const snapshot = this.snapshot()
        for (const listener of this.listeners) {
            try {
                listener(snapshot, changed)
            } catch (error) {
                runtimeLogger.warn('Config change listener failed', { error })
            }
        }
        if (this.flushTimer === null) {
            this.flushTimer = setTimeout(() => {
                this.flushTimer = null
                // 去抖到期后走异步写盘：临时文件写入不占主线程，退出/显式写入仍由 flushSync 兜底。
                void this.flush().catch((error: unknown) => {
                    runtimeLogger.warn('Config persist failed; change kept pending', { error })
                })
            }, 10)
            this.flushTimer.unref?.()
        }
    }

    /**
     * 将合并窗口内的变更写回磁盘。
     *
     * 写盘前先取跨进程锁，再读取磁盘上的最新内容，只让真正改动的字段覆盖磁盘，
     * 其余字段沿用磁盘值（字段级合并），避免不同来源的旧快照互相回退。
     *
     * @param changed 合并窗口内累计变更的点路径
     * @returns 无
     */
    private persist(changed: readonly ConfigPath[]): void {
        mkdirSync(dirname(this.filePath), { recursive: true })
        const changedKeys = new Set<keyof Settings>(
            changed.map((path) => configPathToKey[path] as keyof Settings),
        )
        withConfigFileLock(`${this.filePath}.lock`, () => {
            const disk = this.readForMerge()
            const payload = this.buildPayload(disk, changedKeys, this.dataDirDirty)
            this.writePayloadSync(payload)
            // 落盘成功后才清脏标记：写盘失败时保留待写状态。
            this.dataDirDirty = false
        })
    }

    /**
     * 异步写盘：先在锁外异步写临时文件，再在短临界区内校验并原子改名。
     *
     * 若临界区内检测到内存又有新变更（代次前进）则放弃本次提交，由后续冲刷写出最新值；
     * 若其它进程在锁外期间修改了未触及字段，则在锁内重新合并并重写临时文件。
     *
     * @param changed 本次尝试提交的变更路径
     * @param generation 开始时的内存变更代次
     * @param changedKeys 本次覆盖的扁平设置键
     * @param dataDirDirty 本次是否覆盖数据目录指针
     * @returns 写盘完成时 resolve
     */
    private async persistAsync(
        changed: readonly ConfigPath[],
        generation: number,
        changedKeys: ReadonlySet<keyof Settings>,
        dataDirDirty: boolean,
    ): Promise<void> {
        const temporary = `${this.filePath}.${String(process.pid)}-${randomBytes(4).toString('hex')}.tmp`
        await mkdirAsync(dirname(this.filePath), { recursive: true })
        let committed = false
        try {
            const disk = await this.readForMergeAsync()
            const previewText = `${JSON.stringify(
                this.buildPayload(disk, changedKeys, dataDirDirty),
                null,
                4,
            )}\n`
            await writeFileAsync(temporary, previewText, 'utf8')
            withConfigFileLock(`${this.filePath}.lock`, () => {
                if (this.generation !== generation) {
                    return
                }
                const latestDisk = this.readForMerge()
                const payload = this.buildPayload(latestDisk, changedKeys, dataDirDirty)
                const text = `${JSON.stringify(payload, null, 4)}\n`
                if (text !== previewText) {
                    writeFileSync(temporary, text, 'utf8')
                }
                this.backupCurrentFile()
                renameWithRetry(temporary, this.filePath)
                committed = true
            })
            if (committed && this.generation === generation) {
                for (const path of changed) {
                    this.pendingChanged.delete(path)
                }
                if (dataDirDirty) {
                    this.dataDirDirty = false
                }
            }
        } finally {
            if (!committed) {
                await rmAsync(temporary, { force: true }).catch(() => undefined)
            }
        }
    }

    /**
     * 合并磁盘最新内容与内存变更，生成待写 payload 并回灌内存。
     *
     * @param disk 磁盘上可用的配置内容；不存在或损坏时为 null
     * @param changedKeys 本次覆盖的扁平设置键
     * @param dataDirDirty 本次是否覆盖数据目录指针
     * @returns 分组结构的配置对象
     */
    private buildPayload(
        disk: ConfigFileContent | null,
        changedKeys: ReadonlySet<keyof Settings>,
        dataDirDirty: boolean,
    ): Record<string, unknown> {
        const merged: Record<string, unknown> = { ...this.settingsValue }
        const payload: Record<string, unknown> = { version: configVersion }
        payload['dataDir'] = dataDirDirty || disk === null ? this.dataDirValue : disk.dataDir
        for (const group of configGroupNames) {
            const section: Record<string, unknown> = {}
            for (const [field, key] of Object.entries(
                configGroups[group] as Record<string, keyof Settings>,
            )) {
                const value =
                    disk === null || changedKeys.has(key)
                        ? this.settingsValue[key]
                        : disk.settings[key]
                section[field] = value
                merged[key] = value
            }
            payload[group] = section
        }
        // 合并结果回灌内存：下次写其它字段时，不会又把磁盘上的新值覆盖回旧快照。
        this.settingsValue = merged as unknown as Settings
        this.dataDirValue = payload['dataDir'] as string | null
        return payload
    }

    /**
     * 同步写入 payload：备份现有文件，写临时文件后原子改名（带 Windows 占用重试）。
     *
     * @param payload 待写配置对象
     * @returns 无
     */
    private writePayloadSync(payload: Record<string, unknown>): void {
        this.backupCurrentFile()
        const temporary = `${this.filePath}.${String(process.pid)}-${randomBytes(4).toString('hex')}.tmp`
        writeFileSync(temporary, `${JSON.stringify(payload, null, 4)}\n`, 'utf8')
        renameWithRetry(temporary, this.filePath)
    }

    /**
     * 备份现有配置文件到 `.bak`；配置尚不存在或备份失败时静默跳过。
     *
     * @returns 无
     */
    private backupCurrentFile(): void {
        if (!existsSync(this.filePath)) {
            return
        }
        try {
            copyFileSync(this.filePath, `${this.filePath}.bak`)
        } catch {
            // 备份失败不阻断本次写入；下次仍可重试。
        }
    }

    /**
     * 尝试读取损坏配置的 `.bak` 备份。
     *
     * @returns 可解析的备份对象；不存在或损坏时为 undefined
     */
    private readBackup(): Record<string, unknown> | undefined {
        try {
            const parsed: unknown = JSON.parse(readFileSync(`${this.filePath}.bak`, 'utf8'))
            if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
                return undefined
            }
            const record = parsed as Record<string, unknown>
            if (record['version'] !== configVersion) {
                return undefined
            }
            return record
        } catch {
            return undefined
        }
    }

    /**
     * 读取磁盘上的配置用于字段级合并。
     *
     * 文件缺失、损坏或结构版本不匹配时返回 null，表示「磁盘没有可用内容」，
     * 此时按内存快照整份写回。
     *
     * @returns 磁盘内容；不可用时返回 null
     */
    private readForMerge(): ConfigFileContent | null {
        if (!existsSync(this.filePath)) {
            return null
        }
        try {
            return parseMergedConfig(JSON.parse(readFileSync(this.filePath, 'utf8')))
        } catch {
            return null
        }
    }

    /**
     * 异步读取磁盘配置用于字段级合并，语义与 {@link readForMerge} 相同但不阻塞事件循环。
     *
     * @returns 磁盘内容；不可用时返回 null
     */
    private async readForMergeAsync(): Promise<ConfigFileContent | null> {
        try {
            const raw: string = await readFileAsync(this.filePath, 'utf8')
            return parseMergedConfig(JSON.parse(raw))
        } catch {
            // 文件缺失、损坏或不可读：按磁盘没有可用内容处理，整份写回内存快照。
            return null
        }
    }

    /**
     * 备份当前配置文件。
     *
     * @param suffix 备份原因后缀
     * @returns 无
     */
    private backup(suffix: string): void {
        try {
            copyFileSync(this.filePath, `${this.filePath}.${suffix}-${String(Date.now())}`)
        } catch {
            // 备份失败不阻断启动。
        }
    }
}

/**
 * 把分组结构拍平为扁平设置字段。
 *
 * @param record 磁盘上的配置对象
 * @returns 扁平字段表
 */
/** 可重试的改名错误码：Windows 上目标文件被瞬时占用或权限瞬时不足。 */
const renameRetryCodes = new Set(['EBUSY', 'EPERM', 'EACCES'])

/**
 * 原子替换目标文件，遇到瞬时占用错误时短暂重试（ENG-21）。
 *
 * @param from 临时文件路径
 * @param to 目标文件路径
 * @returns 无
 * @throws {Error} 重试耗尽或非可重试错误时抛出
 */
function renameWithRetry(from: string, to: string): void {
    for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
            renameSync(from, to)
            return
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code
            if (!code || !renameRetryCodes.has(code) || attempt === 2) {
                throw error
            }
            // 配置写入低频，同步短退避即可。
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 * (attempt + 1))
        }
    }
}

/**
 * 把磁盘 JSON 对象解析为字段级合并所需的配置内容。
 *
 * @param raw 已解析的磁盘 JSON
 * @returns 配置内容；形状非法或结构版本不匹配时为 null
 */
function parseMergedConfig(raw: unknown): ConfigFileContent | null {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
        return null
    }
    const record = raw as Record<string, unknown>
    if (record['version'] !== configVersion) {
        return null
    }
    const parsed = parseSettings(flattenRecord(record))
    return {
        version: configVersion,
        dataDir: typeof record['dataDir'] === 'string' ? record['dataDir'] : null,
        settings: parsed.settings,
    }
}

function flattenRecord(record: Record<string, unknown>): Record<string, unknown> {
    const flat: Record<string, unknown> = {}
    for (const group of configGroupNames) {
        const section = record[group]
        if (typeof section !== 'object' || section === null || Array.isArray(section)) {
            continue
        }
        for (const [field, key] of Object.entries(
            configGroups[group] as Record<string, keyof Settings>,
        )) {
            if (Object.hasOwn(section, field)) {
                flat[key] = (section as Record<string, unknown>)[field]
            }
        }
    }
    return flat
}

/**
 * 校验单个设置字段。
 *
 * @param key 扁平设置键
 * @param value 待校验值
 * @returns 无
 * @throws {TypeError} 取值非法时抛出
 */
function validateField(key: keyof Settings, value: unknown): void {
    const field = settingsSchema.shape[key]
    const parsed = field.safeParse(value)
    if (!parsed.success) {
        throw new TypeError(`配置项 ${key} 非法：${parsed.error.issues[0]?.message ?? '未知错误'}`)
    }
}
