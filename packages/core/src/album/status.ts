import {
    appendFileSync,
    existsSync,
    mkdirSync,
    renameSync,
    rmdirSync,
    rmSync,
    writeFileSync,
} from 'node:fs'
import { randomBytes } from 'node:crypto'
import { dirname, join } from 'node:path'
import type { AppDatabase } from '@picturex/core/db'
import { albumProbeDir } from './layout'

/** 相册能力。 */
export interface AlbumCapabilities {
    /** 是否可写 */
    readonly writable: boolean
    /** 是否支持原子重命名 */
    readonly atomicRename: boolean
    /** 是否支持追加写 */
    readonly appendable: boolean
    /** 文件系统是否区分大小写 */
    readonly caseSensitive: boolean
    /** 是否支持长路径 */
    readonly longPath: boolean
    /** 文件监听是否可靠 */
    readonly watchReliable: boolean
    /** 探测往返延迟，毫秒 */
    readonly latencyMs: number
    /** IO 画像 */
    readonly ioProfile: 'local-ssd' | 'local-hdd' | 'readonly'
}

/** 相册状态。 */
export type AlbumStatus = 'online' | 'offline' | 'readonly' | 'error'

/** 探测参数。 */
export interface ProbeOptions {
    /** 强制指定 IO 画像 */
    readonly ioProfile?: AlbumCapabilities['ioProfile']
    /** 当前时间，便于测试 */
    readonly now?: number
    /** 忽略缓存的能力结果，重新写文件探测 */
    readonly force?: boolean
}

/**
 * 探测相册根目录能力。
 *
 * 通过临时文件验证写、追加、重命名与大小写行为，并记录延迟。
 *
 * @param root 相册根目录
 * @param options 探测参数
 * @param dataDir 相册数据目录；写入探测与临时文件都放这里
 * @returns 相册能力
 */
export function probeAlbumCapabilities(
    root: string,
    options: ProbeOptions = {},
    dataDir: string = root,
): AlbumCapabilities {
    const started = performance.now()
    if (!existsSync(root)) {
        return {
            writable: false,
            atomicRename: false,
            appendable: false,
            caseSensitive: false,
            longPath: false,
            watchReliable: false,
            latencyMs: 0,
            ioProfile: 'readonly',
        }
    }
    const probeDir = albumProbeDir(dataDir)
    const token = randomBytes(4).toString('hex')
    let writable = false
    let appendable = false
    let atomicRename = false
    let caseSensitive = false
    try {
        mkdirSync(probeDir, { recursive: true })
        const first = join(probeDir, `${token}.tmp`)
        writeFileSync(first, 'probe')
        writable = true
        appendFileSync(first, 'x')
        appendable = true
        const second = join(probeDir, `${token}.renamed`)
        renameSync(first, second)
        atomicRename = existsSync(second)
        const lower = join(probeDir, `${token}-case.tmp`)
        writeFileSync(lower, 'a')
        caseSensitive = !existsSync(join(probeDir, `${token}-case.TMP`))
    } catch {
        // 写入失败时 writable 保持探测前的状态
    } finally {
        try {
            rmSync(probeDir, { recursive: true, force: true })
            // `backup/` 只在探测时用到：探针目录删掉后父目录若已空，一并清理，
            // 否则每个相册的 `.px` 都会常驻一个空 backup 目录。
            rmdirSync(dirname(probeDir))
        } catch {
            // 目录非空或删除失败时保留，清理动作不影响探测结果
        }
    }

    const latencyMs = Math.max(0, Math.round(performance.now() - started))
    const ioProfile = options.ioProfile ?? (!writable ? 'readonly' : 'local-ssd')

    return {
        writable,
        atomicRename,
        appendable,
        caseSensitive,
        longPath: root.length > 240,
        watchReliable: mismatchWatch(ioProfile),
        latencyMs,
        ioProfile,
    }
}

/**
 * 判断文件监听是否可靠；远程与机械盘默认不可靠。
 *
 * @param ioProfile IO 画像
 * @returns 是否可靠
 */
function mismatchWatch(ioProfile: AlbumCapabilities['ioProfile']): boolean {
    return ioProfile === 'local-ssd'
}

/**
 * 根据能力与可达性推导相册状态。
 *
 * @param capabilities 相册能力
 * @param reachable 是否可达
 * @returns 相册状态
 */
export function resolveAlbumStatus(
    capabilities: AlbumCapabilities,
    reachable: boolean,
): AlbumStatus {
    if (!reachable) {
        return 'offline'
    }
    if (!capabilities.writable) {
        return 'readonly'
    }
    return 'online'
}

/**
 * 保存相册状态到本地索引。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param status 相册状态
 * @returns 是否更新了相册行
 */
export function saveAlbumStatus(
    database: AppDatabase,
    albumId: string,
    status: AlbumStatus,
): boolean {
    const result = database
        .prepare('UPDATE albums SET status = ? WHERE id = ?')
        .run(status, albumId) as { changes: number }
    return Number(result.changes) > 0
}

/**
 * 保存相册能力到本地索引。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param capabilities 相册能力
 * @returns 是否更新了相册行
 */
export function saveAlbumCapabilities(
    database: AppDatabase,
    albumId: string,
    capabilities: AlbumCapabilities,
): boolean {
    const result = database
        .prepare('UPDATE albums SET capabilities_json = ? WHERE id = ?')
        .run(JSON.stringify(capabilities), albumId) as { changes: number }
    return Number(result.changes) > 0
}

/**
 * 读取本地索引中的相册状态。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @returns 相册状态；相册不存在返回 null
 */
export function readAlbumStatus(database: AppDatabase, albumId: string): AlbumStatus | null {
    const row = database.prepare('SELECT status FROM albums WHERE id = ?').get(albumId) as
        { status: string } | undefined
    return row ? (row.status as AlbumStatus) : null
}

/**
 * 探测相册并刷新状态与能力索引。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param root 相册根目录
 * @param options 探测参数
 * @param dataDir 相册数据目录；缺省时与相册根相同
 * @returns 相册状态与能力
 */
export function refreshAlbumState(
    database: AppDatabase,
    albumId: string,
    root: string,
    options: ProbeOptions = {},
    dataDir: string = root,
): { status: AlbumStatus; capabilities: AlbumCapabilities } {
    const reachable = existsSync(root)
    const cached = options.force ? null : readCachedCapabilities(database, albumId)
    // 启动期不给每个相册都写探针文件：能力结果已经落库时直接复用，
    // 只按「目录是否可达」重算在线/离线；真正的重新探测由设置页显式触发。
    const capabilities = cached ?? probeAlbumCapabilities(root, options, dataDir)
    const status = resolveAlbumStatus(capabilities, reachable)
    if (cached === null) {
        saveAlbumCapabilities(database, albumId, capabilities)
    }
    if (readAlbumStatus(database, albumId) !== status) {
        saveAlbumStatus(database, albumId, status)
    }
    return { status, capabilities }
}

/**
 * 读取已缓存的能力结果。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @returns 能力；未缓存或结构不完整时返回 null
 */
function readCachedCapabilities(database: AppDatabase, albumId: string): AlbumCapabilities | null {
    const row = database
        .prepare('SELECT capabilities_json FROM albums WHERE id = ?')
        .get(albumId) as { capabilities_json: string } | undefined
    if (!row || row.capabilities_json.length <= 2) {
        return null
    }
    try {
        const parsed = JSON.parse(row.capabilities_json) as Partial<AlbumCapabilities>
        if (
            typeof parsed.ioProfile !== 'string' ||
            typeof parsed.writable !== 'boolean' ||
            typeof parsed.atomicRename !== 'boolean' ||
            typeof parsed.appendable !== 'boolean' ||
            typeof parsed.caseSensitive !== 'boolean' ||
            typeof parsed.longPath !== 'boolean' ||
            typeof parsed.watchReliable !== 'boolean' ||
            typeof parsed.latencyMs !== 'number'
        ) {
            return null
        }
        return parsed as AlbumCapabilities
    } catch {
        return null
    }
}
