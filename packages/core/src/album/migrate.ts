import {
    existsSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    renameSync,
    rmSync,
    unlinkSync,
    writeFileSync,
} from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { isFileLockStale } from '../locks/file-lock'
import { albumStateDir } from './layout'
import { albumTrashDir, albumTrashFileName } from '../media/trash'
import {
    getAlbumMeta,
    putAlbumMeta,
    writeAlbumSnapshotMeta,
    writeAlbumSyncMeta,
    writeSequenceState,
} from './sync-state'
import { openAlbumDatabase } from './album-db'

/**
 * 0.1.0 相册包迁移。
 *
 * 把 0.1.0 基线的相册布局就地升级到当前结构，全程幂等：
 * - `album.db` → `index.db`（按公共列合并后删旧库）；
 * - `metadata/sequence.json` 的序号、`album.json` 的计数与快照指针转存
 *   `index.db.meta`，`compaction.json` 直接清理；
 * - 已删除资产的媒体文件从媒体根移入 `.px/trash/`（仅自有相册）；
 * - 清理旧同步日志、旧缩略图、旧向量与陈旧锁文件。
 *
 * 可重建内容不迁移，旧文件一律删除。迁移完成后在 `index.db.meta` 写入版本标记，
 * 后续启动直接跳过。
 */

/** 0.1.0 数据迁移完成标记的键。 */
const MIGRATION_MARKER = 'legacy_migrated_at'

/** 目录布局完成标记的键。 */
const LAYOUT_MARKER = 'layout_version'

/** 当前目录布局版本：`.px` 顶层只允许 trash/backup 两个目录。 */
const LAYOUT_VERSION = 'flat-1'

/** 本进程内已做过当前布局巡检的数据目录：同一进程只巡检一次。 */
const inspectedCurrentLayouts = new Set<string>()

/**
 * 已打标签、可自动迁移的基线版本。
 *
 * 只有在这里登记的版本才会被识别并迁移；遇到未登记的旧布局一律跳过并在日志中说明，
 * 避免半套迁移把用户数据改坏。新增正式版时把版本号追加入表，并在
 * {@link migrateAlbumPackage} 里补对应的升级步骤。
 */
export const TAGGED_BASELINES = ['0.1.0'] as const

/** 可迁移基线版本类型。 */
export type TaggedBaseline = (typeof TAGGED_BASELINES)[number]

/** 旧版索引库文件名。 */
const LEGACY_INDEX_DB = 'album.db'

/** 旧版元数据目录名。 */
const LEGACY_METADATA_DIR = 'metadata'

/** 旧版导入锁文件名。 */
const LEGACY_IMPORT_LOCK = 'import.lock'

/** 旧版序号文件名。 */
const LEGACY_SEQUENCE_FILE = 'sequence.json'

/** 旧版压缩租约文件名。 */
const LEGACY_COMPACTION_FILE = 'compaction.json'

/** 单个相册的迁移结果。 */
export interface AlbumMigrationResult {
    /** 是否由 `album.db` 生成了 `index.db` */
    readonly indexDatabase: boolean
    /** 是否写入了序号状态 */
    readonly sequence: boolean
    /** 是否写入了压缩租约 */
    readonly compaction: boolean
    /** 移入回收站的文件数 */
    readonly trashedFiles: number
    /** 清理的陈旧锁文件数 */
    readonly removedLocks: number
    /** 是否把 album.json 收敛为纯设置 */
    readonly slimmedManifest: boolean
    /** 是否发生目录扁平化或旁文件清理 */
    readonly flattened: boolean
    /** 识别到的基线版本；无旧布局时为 null */
    readonly baseline: TaggedBaseline | null
    /** 本次是否执行了迁移（已是当前布局的相册为 false） */
    readonly migrated: boolean
}

/** 迁移参数。 */
export interface MigrateAlbumPackageOptions {
    /** 相册数据目录（普通相册为 `<相册根>/.px`，关联相册为本地 link 目录） */
    readonly dataDir: string
    /** 相册媒体根；省略时不移动回收站文件（关联相册与散装相册） */
    readonly mediaRoot?: string
    /** 当前时间，便于测试 */
    readonly now?: number
}

/** 旧版序号文件内容。 */
interface LegacySequenceState {
    /** 下一个可分配序号 */
    next?: number
    /** 块大小 */
    blockSize?: number
    /** 更新时间 */
    updatedAt?: number
}

/** 待移动的已删除资产行。 */
interface DeletedAssetRow {
    /** 资产序号 */
    seq: number
    /** 相对媒体根的存储键 */
    storage_key: string
}

/**
 * 读取迁移标记。
 *
 * @param dataDir 相册数据目录
 * @returns 标记值；未迁移时为 null
 */
function readMarker(dataDir: string): string | null {
    return getAlbumMeta(dataDir, MIGRATION_MARKER)
}

/**
 * 写入迁移与布局标记。
 *
 * @param dataDir 相册数据目录
 * @param now 当前时间
 * @param baseline 识别到的基线版本
 * @returns 无
 */
function writeMarkers(dataDir: string, now: number, baseline: TaggedBaseline): void {
    putAlbumMeta(dataDir, MIGRATION_MARKER, `${baseline}@${String(now)}`)
    putAlbumMeta(dataDir, LAYOUT_MARKER, LAYOUT_VERSION)
}

/**
 * 读取布局标记。
 *
 * @param dataDir 相册数据目录
 * @returns 布局版本；未迁移时为 null
 */
function readLayoutMarker(dataDir: string): string | null {
    return getAlbumMeta(dataDir, LAYOUT_MARKER)
}

/**
 * 判断 `album.json` 是否仍带 0.1.0 的批量/同步字段。
 *
 * 早期版本把 assets[]、counts、快照指针写在清单里；后来即使目录已经扁平化，
 * 清单也可能没收敛，需要单独识别并继续处理。
 *
 * @param dataDir 相册数据目录
 * @returns 带旧字段返回 true
 */
function hasLegacyManifestFields(dataDir: string): boolean {
    const path = join(dataDir, 'album.json')
    if (!existsSync(path)) {
        return false
    }
    try {
        const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
        return ['assets', 'counts', 'maxAssetSeq', 'includedSegments', 'snapshot', 'revision'].some(
            (key) => raw[key] !== undefined,
        )
    } catch {
        return false
    }
}

/**
 * 识别相册数据目录属于哪个已打标签的基线。
 *
 * 依据旧布局残留判断；只有登记在 {@link TAGGED_BASELINES} 的版本才会返回。
 *
 * @param dataDir 相册数据目录
 * @returns 基线版本；无法识别或未登记时为 null
 */
function detectBaseline(dataDir: string): TaggedBaseline | null {
    const hasLegacy =
        existsSync(join(dataDir, LEGACY_INDEX_DB)) ||
        existsSync(join(dataDir, LEGACY_METADATA_DIR)) ||
        existsSync(join(dataDir, 'thumbs')) ||
        existsSync(join(dataDir, 'tmp')) ||
        // 同步子系统移除后，残留的 sync.db 也是需要清理的旧布局。
        existsSync(join(dataDir, 'sync.db')) ||
        hasLegacyManifestFields(dataDir)
    if (!hasLegacy) {
        return null
    }
    const marker = readMarker(dataDir)
    const declared = marker?.split('@')[0]
    if (declared !== undefined && declared.length > 0) {
        return (TAGGED_BASELINES as readonly string[]).includes(declared)
            ? (declared as TaggedBaseline)
            : null
    }
    return '0.1.0'
}

/**
 * 把旧索引库合并进 `index.db`。
 *
 * 旧版可能已经被新代码打开过（两库并存）：此时合并而不是覆盖，`index.db` 为准，
 * 旧库里多出来的行按主键补齐。合并后旧库移到 `legacy-backup/` 留档，不再参与读取。
 *
 * @param db 已打开的新索引库
 * @param legacyPath 旧索引库路径
 * @returns 无
 * @throws {Error} 合并失败时抛出，调用方记日志后继续
 */
function mergeLegacyIndexDatabase(db: DatabaseSync, legacyPath: string): void {
    const escaped = legacyPath.replace(/'/g, "''")
    db.exec(`ATTACH DATABASE '${escaped}' AS legacy`)
    try {
        db.exec('BEGIN IMMEDIATE')
        try {
            for (const table of ['assets', 'tags', 'asset_tags', 'lqip', 'meta']) {
                const exists = db
                    .prepare(
                        `SELECT 1 AS ok FROM legacy.sqlite_master WHERE type = 'table' AND name = ?`,
                    )
                    .get(table)
                if (exists === undefined) {
                    continue
                }
                const columnsOf = (schema: string): string[] =>
                    (
                        db.prepare(`PRAGMA ${schema}.table_info(${table})`).all() as unknown as {
                            name: string
                        }[]
                    ).map((row) => row.name)
                const target = new Set(columnsOf('main'))
                // 只搬两张表共有的列：旧库结构可能缺列（早期版本或手工库）。
                const shared = columnsOf('legacy').filter((column) => target.has(column))
                if (shared.length === 0) {
                    continue
                }
                const list = shared.join(', ')
                db.exec(
                    `INSERT OR IGNORE INTO main.${table} (${list}) SELECT ${list} FROM legacy.${table}`,
                )
            }
            db.exec('COMMIT')
        } catch (error) {
            db.exec('ROLLBACK')
            throw error
        }
    } finally {
        db.exec('DETACH DATABASE legacy')
    }
}

/**
 * 把旧 `album.db` 升级为 `index.db`。
 *
 * 三种情况：
 * - 只有旧库：先把 WAL 合并回主文件并切回 DELETE，再改名（失败则整文件复制）；
 * - 两库并存：按主键合并旧库内容，`index.db` 优先；
 * - 已完成：旧库统一移到 `legacy-backup/` 留档。
 *
 * @param dataDir 相册数据目录
 * @returns 是否完成升级
 */
function migrateIndexDatabase(dataDir: string): boolean {
    const legacyPath = join(dataDir, LEGACY_INDEX_DB)
    if (!existsSync(legacyPath)) {
        return false
    }
    // 建好目标库后按公共列逐表合并，再删除旧库；不走改名，避免缓存连接读到旧句柄。
    const db = openAlbumDatabase(dataDir)
    mergeLegacyIndexDatabase(db, legacyPath)
    rmSync(legacyPath, { force: true })
    for (const suffix of ['-wal', '-shm']) {
        rmSync(`${legacyPath}${suffix}`, { force: true })
    }
    return true
}

/**
 * 把旧序号文件写进 `index.db.meta`。
 *
 * 仅在目标键不存在时写入；分配时仍以旧 JSON 作一次只读兜底。
 *
 * @param dataDir 相册数据目录
 * @returns 是否写入
 */
function migrateSequence(dataDir: string): boolean {
    const path = [
        join(dataDir, LEGACY_METADATA_DIR, LEGACY_SEQUENCE_FILE),
        join(albumStateDir(dataDir), LEGACY_SEQUENCE_FILE),
    ].find((candidate) => existsSync(candidate))
    if (path === undefined) {
        return false
    }
    let raw: LegacySequenceState
    try {
        raw = JSON.parse(readFileSync(path, 'utf8')) as LegacySequenceState
    } catch {
        return false
    }
    const next = raw.next
    const blockSize = raw.blockSize
    if (
        typeof next !== 'number' ||
        !Number.isInteger(next) ||
        next <= 0 ||
        typeof blockSize !== 'number' ||
        !Number.isInteger(blockSize) ||
        blockSize <= 0
    ) {
        return false
    }
    if (getAlbumMeta(dataDir, 'sequence_next') !== null) {
        return false
    }
    writeSequenceState(dataDir, {
        next,
        blockSize,
        updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : Date.now(),
    })
    return true
}

/**
 * 清理旧的压缩租约文件（同步子系统已移除）。
 *
 * @param dataDir 相册数据目录
 * @returns 是否删除
 */
function removeLegacyCompaction(dataDir: string): boolean {
    const path = join(dataDir, LEGACY_METADATA_DIR, LEGACY_COMPACTION_FILE)
    if (!existsSync(path)) {
        return false
    }
    rmSync(path, { force: true })
    return true
}

/**
 * 把已删除资产的媒体文件从媒体根移入回收站。
 *
 * 0.1.0 的软删除只改数据库、文件留在原处；这里按当前布局搬一次。
 * 目标已存在或源文件缺失时跳过，保证可重复执行。
 *
 * @param dataDir 相册数据目录
 * @param mediaRoot 媒体根
 * @returns 实际移动的文件数
 */
function moveDeletedAssetsToTrash(dataDir: string, mediaRoot: string): number {
    const db = openAlbumDatabase(dataDir)
    const rows = db
        .prepare(
            `SELECT seq, storage_key FROM assets
             WHERE deleted_at IS NOT NULL ORDER BY seq ASC`,
        )
        .all() as unknown as DeletedAssetRow[]
    if (rows.length === 0) {
        return 0
    }
    const root = resolve(mediaRoot)
    const trashDir = albumTrashDir(dataDir)
    let moved = 0
    for (const row of rows) {
        const source = resolve(root, row.storage_key)
        if (!source.startsWith(`${root}${sep}`) || !existsSync(source)) {
            continue
        }
        const target = join(trashDir, albumTrashFileName(row.seq, row.storage_key))
        if (existsSync(target)) {
            continue
        }
        try {
            mkdirSync(trashDir, { recursive: true })
            renameSync(source, target)
            moved += 1
        } catch {
            // 跨盘或占用时保留原文件，恢复流程仍能按「文件在媒体根」处理。
        }
    }
    return moved
}

/**
 * 清理 0.1.0 遗留的陈旧锁文件。
 *
 * 旧导入锁写在 `metadata/import.lock`，新的统一写入锁是 `<dataDir>/lock`；
 * 只有已过期的旧锁才删除，活跃锁保留（可能仍有进程在写）。
 *
 * @param dataDir 相册数据目录
 * @returns 删除的文件数
 */
function removeLegacyLocks(dataDir: string): number {
    let removed = 0
    for (const path of [
        join(dataDir, LEGACY_METADATA_DIR, LEGACY_IMPORT_LOCK),
        join(albumStateDir(dataDir), LEGACY_IMPORT_LOCK),
    ]) {
        if (!existsSync(path) || !isFileLockStale(path)) {
            continue
        }
        try {
            unlinkSync(path)
            removed += 1
        } catch {
            // 占用时保留，下次启动再试。
        }
    }
    return removed
}

/**
 * 把清单的格式版本归零。
 *
 * 迁移完成后目录已经是当前结构，清单里的版本号必须跟着走；
 * 否则 `openAlbumData` 的版本闸会继续拒绝打开这个相册。
 *
 * @param dataDir 相册数据目录
 * @returns 是否改写了清单
 */
function normalizeManifestVersion(dataDir: string): boolean {
    const path = join(dataDir, 'album.json')
    if (!existsSync(path)) {
        return false
    }
    try {
        const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
        if (raw['formatVersion'] === 0) {
            return false
        }
        raw['formatVersion'] = 0
        const temporary = path + '.tmp'
        writeFileSync(temporary, JSON.stringify(raw, null, 4) + '\n')
        renameSync(temporary, path)
        return true
    } catch {
        // 清单不可解析时保持原样：留给打开相册时报错，不在迁移里吞掉。
        return false
    }
}
/**
 * 把 `album.json` 收敛为纯设置，旧批量字段与同步状态转存 `index.db.meta`。
 *
 * 0.1.0 的清单里混有 `assets[]`、`counts`、`maxAssetSeq`、`includedSegments`、
 * `snapshot*`、`revision`。透明迁移把它们按语义拆走：状态进 `index.db.meta`，
 * 资产条目本来就是可从索引库重建的冗余数据，直接丢弃。
 *
 * @param dataDir 相册数据目录
 * @param now 当前时间
 * @returns 是否重写了清单
 */
function slimAlbumManifest(dataDir: string, now: number): boolean {
    const path = join(dataDir, 'album.json')
    if (!existsSync(path)) {
        return false
    }
    let raw: Record<string, unknown>
    try {
        const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return false
        }
        raw = parsed as Record<string, unknown>
    } catch {
        return false
    }
    const hasBulk = [
        'assets',
        'counts',
        'maxAssetSeq',
        'includedSegments',
        'snapshot',
        'snapshotSha256',
        'revision',
    ].some((key) => raw[key] !== undefined)
    if (!hasBulk) {
        return false
    }
    const revision = typeof raw['revision'] === 'number' ? raw['revision'] : 0
    const snapshot = typeof raw['snapshot'] === 'string' ? raw['snapshot'] : null
    const snapshotSha256 = typeof raw['snapshotSha256'] === 'string' ? raw['snapshotSha256'] : null
    if (snapshot !== null && snapshotSha256 !== null) {
        writeAlbumSnapshotMeta(dataDir, {
            revision,
            snapshot,
            snapshotSha256,
            device: 'legacy',
        })
    }
    const countsRaw = raw['counts']
    const counts =
        countsRaw !== null && typeof countsRaw === 'object'
            ? {
                  assets: Number((countsRaw as { assets?: unknown }).assets ?? 0),
                  tags: Number((countsRaw as { tags?: unknown }).tags ?? 0),
                  pixivLinks: Number((countsRaw as { pixivLinks?: unknown }).pixivLinks ?? 0),
              }
            : { assets: 0, tags: 0, pixivLinks: 0 }
    const includedRaw = raw['includedSegments']
    const includedSegments = Array.isArray(includedRaw)
        ? includedRaw.filter(
              (item): item is { device: string; file: string; sha256: string } =>
                  item !== null &&
                  typeof item === 'object' &&
                  typeof (item as { device?: unknown }).device === 'string' &&
                  typeof (item as { file?: unknown }).file === 'string' &&
                  typeof (item as { sha256?: unknown }).sha256 === 'string',
          )
        : []
    writeAlbumSyncMeta(dataDir, {
        includedSegments,
        counts,
        maxAssetSeq: typeof raw['maxAssetSeq'] === 'number' ? raw['maxAssetSeq'] : 0,
    })

    const slim: Record<string, unknown> = {
        id: raw['id'],
        name: raw['name'],
        // 迁移完成后目录就是当前结构，版本号必须归零，否则下次打开仍会被版本闸拒绝。
        formatVersion: 0,
        createdAt: typeof raw['createdAt'] === 'number' ? raw['createdAt'] : now,
        updatedAt: typeof raw['updatedAt'] === 'number' ? raw['updatedAt'] : now,
    }
    const temporary = `${path}.tmp`
    writeFileSync(temporary, `${JSON.stringify(slim, null, 4)}\n`)
    renameSync(temporary, path)
    return true
}

/**
 * 扁平化相册数据目录：顶层只保留 trash 与 backup 两个目录。
 *
 * 透明迁移不留备份：`metadata/` 与 `tmp/` 搬进 `backup/` 对应子目录（仍在用的状态文件
 * 与导入临时文件），旧缩略图与旧库留档直接删除。搬不走的残留也直接清理，
 * 让顶层只剩 `album.json`、三个库文件与 `lock`。
 *
 * @param dataDir 相册数据目录
 * @param now 当前时间，便于测试
 * @returns 是否发生了移动或清理
 */
function flattenAlbumDataDir(dataDir: string, now: number): boolean {
    void now
    let changed = false
    // 旧缩略图、旧库留档与已移除的 sync.db 都是派生/冗余数据，直接删除。
    // 序号/快照/计数已迁入 index.db.meta；向量与缩略图可从原图重建，无需迁移。
    for (const redundant of ['thumbs', 'legacy-backup', 'sync.db']) {
        const path = join(dataDir, redundant)
        if (existsSync(path)) {
            rmSync(path, { recursive: true, force: true })
            changed = true
        }
    }
    // 旧 metadata/ 与 tmp/ 的内容要么已迁入 index.db，要么是可重建的临时文件：
    // 透明升级直接清理，不生成 backup 存档。
    for (const legacyDir of [LEGACY_METADATA_DIR, 'tmp']) {
        const path = join(dataDir, legacyDir)
        if (existsSync(path)) {
            rmSync(path, { recursive: true, force: true })
            changed = true
        }
    }

    // 旧版本曾把迁移前快照留在 backup/pre-migration-*；透明升级不再保留，一并清理。
    const backupRoot = join(dataDir, 'backup')
    if (existsSync(backupRoot)) {
        for (const entry of readdirSync(backupRoot)) {
            if (entry.startsWith('pre-migration-')) {
                rmSync(join(backupRoot, entry), { recursive: true, force: true })
                changed = true
            }
        }
    }

    // 同步子系统已移除：backup/state 下的日志段/快照/JSON 全部作废。
    if (existsSync(albumStateDir(dataDir))) {
        rmSync(albumStateDir(dataDir), { recursive: true, force: true })
        changed = true
    }

    // 序号与租约已进 index.db：旧的 JSON 状态文件不再需要。
    for (const stale of ['sequence.json', 'compaction.json']) {
        const path = join(albumStateDir(dataDir), stale)
        if (existsSync(path)) {
            rmSync(path, { force: true })
            changed = true
        }
    }

    // 清理 JSON/SQLite 的临时与孤立旁文件：顶层不再散落半成品。
    const known = new Set(['album.json', 'index.db', 'vectors.db', 'lock'])
    for (const entry of readdirSync(dataDir)) {
        if (known.has(entry) || entry === 'trash' || entry === 'backup') {
            continue
        }
        const path = join(dataDir, entry)
        if (entry.endsWith('-wal') || entry.endsWith('-shm')) {
            // 主库已被移走或删掉时，孤立旁文件没有意义。
            const main = path.slice(0, path.length - 4)
            if (!existsSync(main)) {
                rmSync(path, { force: true })
                changed = true
            }
            continue
        }
        if (entry.endsWith('.tmp') || entry.includes('.bak') || entry.endsWith('.json.old')) {
            rmSync(path, { recursive: true, force: true })
            changed = true
        }
    }
    return changed
}

/**
 * 迁移单个相册包到当前结构。
 *
 * 幂等：布局标记已是当前版本时只做轻量的残留检查后返回。
 * 基线未登记在 {@link TAGGED_BASELINES} 时直接跳过，交由人工确认。
 *
 * @param options 迁移参数
 * @returns 迁移结果
 * @throws {Error} 数据目录不可创建时抛出
 */
export function migrateAlbumPackage(options: MigrateAlbumPackageOptions): AlbumMigrationResult {
    const { dataDir, mediaRoot } = options
    const now = options.now ?? Date.now()
    const empty: AlbumMigrationResult = {
        indexDatabase: false,
        sequence: false,
        compaction: false,
        trashedFiles: 0,
        removedLocks: 0,
        slimmedManifest: false,
        flattened: false,
        baseline: null,
        migrated: false,
    }
    if (!existsSync(dataDir)) {
        return empty
    }
    const baseline = detectBaseline(dataDir)
    if (readLayoutMarker(dataDir) === LAYOUT_VERSION) {
        if (inspectedCurrentLayouts.has(dataDir)) {
            return empty
        }
        // 布局标记命中后只做一次轻量巡检（收拢顶层残留、收敛旧清单），
        // 之后同一进程内不再重复扫描；迁移本身永不再跑。
        inspectedCurrentLayouts.add(dataDir)
        const slimmedManifest = slimAlbumManifest(dataDir, now) || normalizeManifestVersion(dataDir)
        const flattened = flattenAlbumDataDir(dataDir, now)
        return slimmedManifest || flattened
            ? { ...empty, slimmedManifest, flattened, migrated: true }
            : empty
    }
    if (baseline === null) {
        // 既不是当前布局，也不属于任何已登记基线：不猜，留给人工处理。
        return empty
    }
    // 就地透明升级：旧库合并后删除，旧元数据在扁平化阶段清理，不保留副本。
    const indexDatabase = migrateIndexDatabase(dataDir)
    const sequence = migrateSequence(dataDir)
    const compaction = removeLegacyCompaction(dataDir)
    const trashedFiles = mediaRoot === undefined ? 0 : moveDeletedAssetsToTrash(dataDir, mediaRoot)
    const removedLocks = removeLegacyLocks(dataDir)
    const slimmedManifest = slimAlbumManifest(dataDir, now) || normalizeManifestVersion(dataDir)
    const flattened = flattenAlbumDataDir(dataDir, now)
    writeMarkers(dataDir, now, baseline ?? '0.1.0')
    return {
        indexDatabase,
        sequence,
        compaction,
        trashedFiles,
        removedLocks,
        slimmedManifest,
        flattened,
        baseline: baseline ?? '0.1.0',
        migrated: true,
    }
}

/**
 * 判断相册数据目录是否仍带 0.1.0 布局。
 *
 * 仅用于诊断与日志：有 `album.db`、旧 `metadata/sequence.json` 或旧导入锁即视为旧布局。
 *
 * @param dataDir 相册数据目录
 * @returns 需要迁移返回 true
 */
export function needsLegacyMigration(dataDir: string): boolean {
    if (!existsSync(dataDir)) {
        return false
    }
    const layoutCurrent =
        existsSync(join(dataDir, 'index.db')) && readLayoutMarker(dataDir) === LAYOUT_VERSION
    if (layoutCurrent) {
        return false
    }
    return (
        existsSync(join(dataDir, LEGACY_INDEX_DB)) ||
        existsSync(join(dataDir, LEGACY_METADATA_DIR)) ||
        existsSync(join(dataDir, 'thumbs')) ||
        existsSync(join(dataDir, 'tmp')) ||
        existsSync(join(dataDir, LEGACY_METADATA_DIR, LEGACY_SEQUENCE_FILE)) ||
        existsSync(join(dataDir, LEGACY_METADATA_DIR, LEGACY_COMPACTION_FILE)) ||
        existsSync(join(dataDir, LEGACY_METADATA_DIR, LEGACY_IMPORT_LOCK))
    )
}

/**
 * 计算旧版索引库路径，供迁移日志与测试使用。
 *
 * @param dataDir 相册数据目录
 * @returns `album.db` 绝对路径
 */
export function legacyIndexDatabasePath(dataDir: string): string {
    return join(dataDir, LEGACY_INDEX_DB)
}

/**
 * 计算旧版元数据目录路径。
 *
 * @param dataDir 相册数据目录
 * @returns `metadata` 目录绝对路径
 */
export function legacyMetadataDir(dataDir: string): string {
    return join(dataDir, LEGACY_METADATA_DIR)
}

/** 旧版向量缓存目录名（相对相册根）。 */
export const LEGACY_VECTOR_DIR = 'metadata/vectors'

/**
 * 计算旧版向量缓存目录路径。
 *
 * @param albumRoot 相册根目录
 * @returns `metadata/vectors` 绝对路径
 */
export function legacyVectorDir(albumRoot: string): string {
    return join(albumRoot, LEGACY_VECTOR_DIR)
}

/**
 * 删除旧向量目录（导入成功后的收尾步骤）。
 *
 * 透明迁移不留备份：向量已写进 `vectors.db`，旧目录整体删除，媒体根恢复干净。
 *
 * @param dataDir 相册数据目录；仅用于确认目标库可写，保持在签名里便于调用方一致
 * @param albumRoot 相册根目录
 * @returns 是否删除成功
 */
export function removeLegacyVectorDir(dataDir: string, albumRoot: string): boolean {
    const source = legacyVectorDir(albumRoot)
    if (!existsSync(source)) {
        return false
    }
    try {
        rmSync(source, { recursive: true, force: true })
        // 媒体根的 `metadata/` 若是空壳一并清掉，避免留下空目录。
        const parent = join(albumRoot, 'metadata')
        if (existsSync(parent) && readdirSync(parent).length === 0) {
            rmSync(parent, { recursive: true, force: true })
        }
        void dataDir
        return true
    } catch {
        return false
    }
}
