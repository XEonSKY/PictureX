/**
 * 性能基线采集脚本（0.4）。
 *
 * 在 `.dev/perf/<资产数>` 下合成确定性测试数据（真实 SQLite 结构 + 真实缩略图 pack），
 * 然后度量引擎核心读取热路径的耗时并输出 JSON。默认 1 万资产，`--assets 100000`
 * 用于 10 万资产验收；`--check` 对比已提交基线并拦截明显回退。
 *
 * 用法：
 *   node --disable-warning=ExperimentalWarning scripts/perf-baseline.ts [--assets 10000]
 *       [--rounds 7] [--force] [--generate-only] [--json <path>]
 *       [--check] [--update-baseline] [--baseline <path>] [--tolerance 3]
 *
 * 说明：引擎模块由 Vite SSR 加载（等价于构建期转译后的 JS），合成的数据只写入
 * `.dev/perf`（已在 .gitignore 中忽略），不会触碰用户数据根。
 */
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { availableParallelism, cpus, totalmem } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createServer, type ViteDevServer } from 'vite'
import type * as AppDbModule from '../src/main/data/database/app-db.ts'
import type * as ThumbCacheModule from '../src/main/data/media/thumbs/cache.ts'
import type * as ThumbPackModule from '../src/main/data/media/thumbs/pack.ts'
import type * as ThumbPathsModule from '../src/main/data/media/thumbs/paths.ts'
import type * as TagsModule from '../src/main/data/tags/tags.ts'

/** 仓库根目录（相对脚本位置推导，不写绝对路径）。 */
const repoRoot = resolve(import.meta.dirname, '..')

/** 合成数据格式版本；生成逻辑变更时递增，旧夹具自动重建。 */
const fixtureVersion = 1

/** 默认基线文件（随仓库版本化）。 */
const defaultBaselinePath = join(repoRoot, 'scripts', 'perf-baseline.json')

/** 页面大小（与渲染层默认分页一致的一档）。 */
const pageLimit = 200

/** 每相册资产数；固定 20 个相册让单册查询压力随资产总量增长。 */
const albumsCount = 20

/** 固定标签数量。 */
const tagsCount = 200

/** 每条资产挂载的标签数量。 */
const tagsPerAsset = 3

/** 删除资产比例（用于验证软删过滤与索引选择性）。 */
const deletedRatio = 0.02

/** 收藏资产比例。 */
const favoriteRatio = 0.05

/** 视频资产比例。 */
const videoRatio = 0.03

/** 每次缩略图随机读的样本数。 */
const thumbReadSamples = 64

/** 1x1 WebP，用作合成缩略图字节（写入 pack 与读取校验都走真实格式）。 */
const syntheticWebp = Buffer.from(
    'UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA',
    'base64',
)

/** 0.4 支持的合成数据规模。 */
export type PerfAssetCount = 10000 | 100000

/** 命令行参数。 */
export interface PerfArgs {
    /** 合成资产总数 */
    assets: number
    /** 夹具根目录（绝对路径） */
    fixtureDir: string
    /** 性能度量轮数 */
    rounds: number
    /** 忽略已有夹具并重新生成 */
    force: boolean
    /** 只生成夹具不跑基准 */
    generateOnly: boolean
    /** 结果 JSON 输出路径，空表示只打印表格 */
    jsonPath: string | null
    /** 对比基线 */
    check: boolean
    /** 写入基线文件 */
    updateBaseline: boolean
    /** 基线文件路径 */
    baselinePath: string
    /** 允许的基线倍数（含硬件与 CI 波动余量） */
    tolerance: number
}

/** 夹具清单，记录在夹具根目录的 manifest.json。 */
interface FixtureManifest {
    readonly version: number
    readonly assets: number
    readonly albums: number
    readonly tags: number
    readonly generatedAt: string
}

/** 单个指标的度量结果。 */
export interface MetricSample {
    /** 中位数耗时（毫秒） */
    readonly ms: number
    /** 最小值（毫秒） */
    readonly minMs: number
    /** 最大值（毫秒） */
    readonly maxMs: number
}

/** 一次基线运行的结果。 */
export interface PerfResult {
    /** 结果结构版本 */
    readonly schemaVersion: 1
    /** 采集时间（ISO） */
    readonly generatedAt: string
    /** 机器信息；只用于解读，不参与门禁比较 */
    readonly environment: {
        readonly platform: string
        readonly arch: string
        readonly node: string
        readonly cpuModel: string
        readonly cpuCount: number
        readonly totalMemoryMb: number
    }
    /** 数据集信息 */
    readonly dataset: {
        readonly assets: number
        readonly albums: number
        readonly tags: number
        readonly deleted: number
        readonly videos: number
    }
    /** 每项指标的度量轮数 */
    readonly rounds: number
    /** 指标名 → 耗时 */
    readonly metrics: Record<string, MetricSample>
}

/**
 * 解析命令行参数。
 *
 * @param argv 进程参数（不含 node 与脚本路径）
 * @returns 解析后的参数
 * @throws {RangeError} 参数值非法时抛出
 */
export function parsePerfArgs(argv: readonly string[]): PerfArgs {
    let assets = 10000
    let rounds = 7
    let force = false
    let generateOnly = false
    let jsonPath: string | null = null
    let check = false
    let updateBaseline = false
    let baselinePath = defaultBaselinePath
    let tolerance = 3
    for (let index = 0; index < argv.length; index += 1) {
        const arg = argv[index] ?? ''
        const [flag, inline] = arg.includes('=')
            ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)]
            : [arg, undefined]
        const value = (): string => {
            if (inline !== undefined) return inline
            index += 1
            return argv[index] ?? ''
        }
        if (flag === '--assets') {
            assets = Number(value())
        } else if (flag === '--rounds') {
            rounds = Number(value())
        } else if (flag === '--force') {
            force = true
        } else if (flag === '--generate-only') {
            generateOnly = true
        } else if (flag === '--json') {
            jsonPath = resolve(repoRoot, value())
        } else if (flag === '--check') {
            check = true
        } else if (flag === '--update-baseline') {
            updateBaseline = true
        } else if (flag === '--baseline') {
            baselinePath = resolve(repoRoot, value())
        } else if (flag === '--tolerance') {
            tolerance = Number(value())
        } else {
            throw new RangeError('未知参数：' + arg)
        }
    }
    if (!Number.isInteger(assets) || assets < 100) {
        throw new RangeError('--assets 必须是 >= 100 的整数')
    }
    if (!Number.isInteger(rounds) || rounds < 1 || rounds > 50) {
        throw new RangeError('--rounds 必须是 1-50 的整数')
    }
    if (!Number.isFinite(tolerance) || tolerance < 1) {
        throw new RangeError('--tolerance 必须是 >= 1 的数字')
    }
    return {
        assets,
        fixtureDir: join(repoRoot, '.dev', 'perf', String(assets)),
        rounds,
        force,
        generateOnly,
        jsonPath,
        check,
        updateBaseline,
        baselinePath,
        tolerance,
    }
}

/**
 * 确定性伪随机数生成器（mulberry32）。
 *
 * @param seed 初始种子
 * @returns 返回 [0,1) 随机数的函数
 */
function createRandom(seed: number): () => number {
    let state = seed >>> 0
    return () => {
        state += 0x6d2b79f5
        let t = state
        t = Math.imul(t ^ (t >>> 15), t | 1)
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
}

/**
 * 生成十六进制伪随机串。
 *
 * @param length 字符数
 * @param next 随机数函数
 * @returns 小写十六进制串
 */
function hexOf(length: number, next: () => number): string {
    let out = ''
    for (let index = 0; index < length; index += 1) {
        out += Math.floor(next() * 16).toString(16)
    }
    return out
}

/** 基准脚本使用的最小 SQL 接口（应用数据库与测试替身都可满足）。 */
interface SqlStatement {
    /** 读取多行 */
    all: (...args: unknown[]) => unknown[]
    /** 读取单行 */
    get: (...args: unknown[]) => unknown
}

/** 基准脚本使用的最小数据库接口。 */
interface SqlDatabase {
    /** 预编译语句 */
    prepare: (sql: string) => SqlStatement
}

/** 引擎模块集合（经 Vite SSR 加载后的真实生产实现）。 */
interface EngineModules {
    readonly openAppDatabase: typeof AppDbModule.openAppDatabase
    readonly appendThumbs: typeof ThumbPackModule.appendThumbs
    readonly thumbPackPath: typeof ThumbPathsModule.thumbPackPath
    readonly getThumb: typeof ThumbCacheModule.getThumb
    readonly listGlobalTags: typeof TagsModule.listGlobalTags
    readonly listTags: typeof TagsModule.listTags
}

/**
 * 通过 Vite SSR 加载引擎模块，绕开 Node 类型剥离不支持参数属性的限制。
 *
 * @returns Vite 服务与引擎模块集合
 */
async function loadEngineModules(): Promise<{ server: ViteDevServer; modules: EngineModules }> {
    const server = await createServer({
        configFile: false,
        root: repoRoot,
        logLevel: 'error',
        appType: 'custom',
        server: {
            middlewareMode: true,
            hmr: false,
            watch: null,
            fs: { allow: [repoRoot] },
        },
    })
    const appDb = (await server.ssrLoadModule(
        '/src/main/data/database/app-db.ts',
    )) as typeof AppDbModule
    const pack = (await server.ssrLoadModule(
        '/src/main/data/media/thumbs/pack.ts',
    )) as typeof ThumbPackModule
    const paths = (await server.ssrLoadModule(
        '/src/main/data/media/thumbs/paths.ts',
    )) as typeof ThumbPathsModule
    const cache = (await server.ssrLoadModule(
        '/src/main/data/media/thumbs/cache.ts',
    )) as typeof ThumbCacheModule
    const tags = (await server.ssrLoadModule('/src/main/data/tags/tags.ts')) as typeof TagsModule
    return {
        server,
        modules: {
            openAppDatabase: appDb.openAppDatabase,
            appendThumbs: pack.appendThumbs,
            thumbPackPath: paths.thumbPackPath,
            getThumb: cache.getThumb,
            listGlobalTags: tags.listGlobalTags,
            listTags: tags.listTags,
        },
    }
}

/**
 * 读取已有夹具清单，缺失或版本/规模不符时返回 null。
 *
 * @param fixtureDir 夹具根目录
 * @param assets 期望资产数
 * @returns 清单或 null
 */
function readManifest(fixtureDir: string, assets: number): FixtureManifest | null {
    const path = join(fixtureDir, 'manifest.json')
    if (!existsSync(path) || !existsSync(join(fixtureDir, 'data', 'app.db'))) {
        return null
    }
    try {
        const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<FixtureManifest>
        return parsed.version === fixtureVersion && parsed.assets === assets
            ? (parsed as FixtureManifest)
            : null
    } catch {
        return null
    }
}

/**
 * 合成确定性夹具：app.db 业务行、thumbs.db 索引与 256/64 档 pack。
 *
 * @param modules 引擎模块集合
 * @param fixtureDir 夹具根目录
 * @param assets 资产总数（>= 100）
 * @returns 清单
 */
async function generateFixture(
    modules: EngineModules,
    fixtureDir: string,
    assets: number,
): Promise<FixtureManifest> {
    const started = Date.now()
    rmSync(fixtureDir, { recursive: true, force: true })
    const dataDir = join(fixtureDir, 'data')
    mkdirSync(dataDir, { recursive: true })
    const database = modules.openAppDatabase(join(dataDir, 'app.db'))
    const next = createRandom(0x9e3779b9 ^ assets)
    const machineId = 'a1b2c3d4'
    const now = 1_760_000_000_000
    const insertAlbum = database.prepare(
        `INSERT INTO albums (id, root_path, name, format_version, revision, capabilities_json,
            status, last_opened_at, last_synced_at, cover_seq, pixiv_mode, kind, data_dir)
         VALUES (?, ?, ?, 1, 0, '{}', 'online', ?, ?, NULL, 0, 'owned', ?)`,
    )
    const insertAsset = database.prepare(
        `INSERT INTO assets (album_id, seq, seq_hex, origin_device, global_id, storage_key,
            filename, ext, mime, kind, size, width, height, duration_ms, sha256, phash,
            taken_at, added_at, deleted_at, favorite, meta_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}')`,
    )
    const insertTag = database.prepare(
        `INSERT INTO global_tags (id, name, name_key, display_name, display_names, origin,
            color, created_at, updated_at) VALUES (?, ?, ?, ?, '{}', 'local', NULL, ?, ?)`,
    )
    const insertAssetTag = database.prepare(
        'INSERT INTO asset_tags (album_id, asset_seq, tag_id, created_at) VALUES (?, ?, ?, ?)',
    )
    const albumIds: string[] = []
    for (let index = 0; index < albumsCount; index += 1) {
        const albumId = (index + 1).toString(16).padStart(12, '0')
        albumIds.push(albumId)
        const albumRoot = join(fixtureDir, 'albums', albumId)
        mkdirSync(join(albumRoot, '.px'), { recursive: true })
        insertAlbum.run(
            albumId,
            albumRoot,
            'Perf Album ' + String(index + 1),
            now,
            now,
            join(albumRoot, '.px'),
        )
    }
    const tagIds: string[] = []
    for (let index = 0; index < tagsCount; index += 1) {
        const tagId = 'b' + (index + 1).toString(16).padStart(11, '0')
        tagIds.push(tagId)
        insertTag.run(
            tagId,
            'tag-' + String(index),
            'tag-' + String(index),
            'Tag ' + String(index),
            now,
            now,
        )
    }
    const perAlbum = Math.ceil(assets / albumsCount)
    let created = 0
    let deleted = 0
    let videos = 0
    /** 每相册当前序号；用于追加到尾部。 */
    const batchSize = 2000
    for (let start = 0; start < assets; start += batchSize) {
        const end = Math.min(assets, start + batchSize)
        database.transaction(() => {
            for (let globalIndex = start; globalIndex < end; globalIndex += 1) {
                const albumIndex = Math.floor(globalIndex / perAlbum)
                const albumId = albumIds[Math.min(albumIndex, albumIds.length - 1)] as string
                const seq = (globalIndex % perAlbum) + 1
                const seqHex = seq.toString(16).padStart(8, '0')
                const isVideo = next() < videoRatio
                const isDeleted = next() < deletedRatio
                const isFavorite = next() < favoriteRatio
                const kind = isVideo ? 'video' : 'image'
                const ext = isVideo ? 'mp4' : 'jpg'
                const filename =
                    (isVideo ? 'VID_' : 'IMG_') + String(globalIndex).padStart(7, '0') + '.' + ext
                const storageKey = 'media/' + filename
                const takenAt = now - Math.floor(next() * 365 * 24 * 3600 * 1000)
                const addedAt = takenAt + Math.floor(next() * 3600 * 1000)
                const width = isVideo ? 1920 : 4000
                const height = isVideo ? 1080 : 3000
                insertAsset.run(
                    albumId,
                    seq,
                    seqHex,
                    machineId,
                    machineId + '-' + albumId + '-' + seqHex,
                    storageKey,
                    filename,
                    ext,
                    isVideo ? 'video/mp4' : 'image/jpeg',
                    kind,
                    isVideo
                        ? 8_000_000 + Math.floor(next() * 20_000_000)
                        : 1_500_000 + Math.floor(next() * 5_000_000),
                    width,
                    height,
                    isVideo ? Math.floor(next() * 600_000) : null,
                    hexOf(64, next),
                    hexOf(16, next),
                    takenAt,
                    addedAt,
                    isDeleted ? now : null,
                    isFavorite ? 1 : 0,
                )
                if (isDeleted) deleted += 1
                if (isVideo) videos += 1
                created += 1
            }
        })
        if (end < assets) {
            await new Promise<void>((resolveYield) => {
                setImmediate(resolveYield)
            })
        }
    }
    // 标签关联：每条资产随机 3 个不重复标签；随后按软删状态批量回填聚合计数与相册标签缓存。
    for (let start = 0; start < assets; start += batchSize) {
        const end = Math.min(assets, start + batchSize)
        database.transaction(() => {
            for (let globalIndex = start; globalIndex < end; globalIndex += 1) {
                const albumIndex = Math.floor(globalIndex / perAlbum)
                const albumId = albumIds[Math.min(albumIndex, albumIds.length - 1)] as string
                const seq = (globalIndex % perAlbum) + 1
                const used = new Set<number>()
                while (used.size < tagsPerAsset) {
                    used.add(Math.floor(next() * tagsCount))
                }
                for (const tagIndex of used) {
                    insertAssetTag.run(albumId, seq, tagIds[tagIndex] as string, now)
                }
            }
        })
        if (end < assets) {
            await new Promise<void>((resolveYield) => {
                setImmediate(resolveYield)
            })
        }
    }
    database.transaction(() => {
        database.prepare('DELETE FROM tag_counts').run()
        database
            .prepare(
                `INSERT INTO tag_counts (tag_id, assets, updated_at)
                 SELECT at.tag_id, COUNT(*), ? FROM asset_tags at
                 JOIN assets a ON a.album_id = at.album_id AND a.seq = at.asset_seq
                 WHERE a.deleted_at IS NULL GROUP BY at.tag_id`,
            )
            .run(now)
        database.prepare('DELETE FROM tag_album_counts').run()
        database
            .prepare(
                `INSERT INTO tag_album_counts (tag_id, album_id, assets)
                 SELECT at.tag_id, at.album_id, COUNT(*) FROM asset_tags at
                 JOIN assets a ON a.album_id = at.album_id AND a.seq = at.asset_seq
                 WHERE a.deleted_at IS NULL GROUP BY at.tag_id, at.album_id`,
            )
            .run()
        database.prepare('DELETE FROM tags').run()
        database
            .prepare(
                `INSERT INTO tags (album_id, id, name, name_key, display_name, display_names,
                     origin, color, asset_count, created_at, updated_at)
                 SELECT at.album_id, g.id, g.name, g.name_key, g.display_name, g.display_names,
                     g.origin, g.color, COUNT(*), g.created_at, g.updated_at
                 FROM asset_tags at
                 JOIN assets a ON a.album_id = at.album_id AND a.seq = at.asset_seq AND a.deleted_at IS NULL
                 JOIN global_tags g ON g.id = at.tag_id
                 GROUP BY at.album_id, g.id`,
            )
            .run()
    })
    // 缩略图：真实 appendThumbs 写 pack，再把偏移回填进 thumbs.thumb_index。
    const rows = database
        .prepare('SELECT album_id, seq, sha256 FROM assets ORDER BY album_id, seq')
        .all() as unknown as { album_id: string; seq: number; sha256: string }[]
    for (const size of [256, 64] as const) {
        const packPath = modules.thumbPackPath(dataDir, size)
        mkdirSync(dirname(packPath), { recursive: true })
        const packId = 'pack-' + String(size) + '.pack'
        const insertThumb = database.prepare(
            `INSERT OR REPLACE INTO thumbs.thumb_index (album_id, asset_seq, size, pack_id,
                offset, length, crc32, fingerprint, state, bytes, last_access, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ready', ?, ?, ?)`,
        )
        for (let start = 0; start < rows.length; start += 1000) {
            const chunk = rows.slice(start, start + 1000)
            const entries = await modules.appendThumbs(
                packPath,
                chunk.map(() => syntheticWebp),
            )
            database.transaction(() => {
                for (let index = 0; index < chunk.length; index += 1) {
                    const row = chunk[index] as { album_id: string; seq: number; sha256: string }
                    const entry = entries[index] as {
                        offset: number
                        length: number
                        crc32: number
                    }
                    insertThumb.run(
                        row.album_id,
                        row.seq,
                        size,
                        packId,
                        entry.offset,
                        entry.length,
                        entry.crc32,
                        row.sha256,
                        entry.length,
                        now,
                        now,
                    )
                }
            })
        }
    }
    database.handle.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    database.close()
    const manifest: FixtureManifest = {
        version: fixtureVersion,
        assets: created,
        albums: albumsCount,
        tags: tagsCount,
        generatedAt: new Date().toISOString(),
    }
    writeFileSync(join(fixtureDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
    console.log(
        '[perf] 夹具已生成：' +
            String(created) +
            ' 资产（' +
            String(videos) +
            ' 视频 / ' +
            String(deleted) +
            ' 已删除），耗时 ' +
            String(((Date.now() - started) / 1000).toFixed(1)) +
            's',
    )
    return manifest
}

/** 单项度量执行函数。 */
type MetricRunner = () => Promise<void> | void

/**
 * 以固定轮数度量一项指标；首轮预热不计入结果。
 *
 * @param rounds 度量轮数（不含预热）
 * @param run 执行一次待测操作
 * @returns 样本
 */
async function measure(rounds: number, run: MetricRunner): Promise<MetricSample> {
    await run()
    const samples: number[] = []
    for (let index = 0; index < rounds; index += 1) {
        const started = performance.now()
        await run()
        samples.push(performance.now() - started)
    }
    samples.sort((left, right) => left - right)
    const median = samples[Math.floor(samples.length / 2)] ?? 0
    return {
        ms: Math.round(median * 1000) / 1000,
        minMs: Math.round((samples[0] ?? 0) * 1000) / 1000,
        maxMs: Math.round((samples[samples.length - 1] ?? 0) * 1000) / 1000,
    }
}

/**
 * 图库首页查询（与 listLibraryAssets 路由同口径：过滤孤儿、排序、取页与计数）。
 *
 * @param database 应用数据库
 * @returns 命中行数与总数
 */
function queryLibraryFirstPage(database: SqlDatabase): { rows: number; total: number } {
    const where =
        'deleted_at IS NULL AND EXISTS (SELECT 1 FROM albums a WHERE a.id = assets.album_id)'
    const order = 'ORDER BY COALESCE(taken_at, added_at) DESC, album_id DESC, seq DESC'
    const rows = database
        .prepare(
            `SELECT global_id, album_id, seq, filename, kind, width, height, size,
                taken_at, added_at, deleted_at, favorite, COALESCE(taken_at, added_at) AS sort_value
             FROM assets WHERE ${where} ${order} LIMIT ${String(pageLimit + 1)}`,
        )
        .all()
    const total = database.prepare('SELECT COUNT(*) AS c FROM assets WHERE ' + where).get() as {
        c: number
    }
    return { rows: rows.length, total: total.c }
}

/**
 * 图库按标签过滤查询（EXISTS 子查询路径）。
 *
 * @param database 应用数据库
 * @param tagId 标签 ID
 * @returns 命中行数与总数
 */
function queryLibraryTagFiltered(
    database: SqlDatabase,
    tagId: string,
): { rows: number; total: number } {
    const where =
        'deleted_at IS NULL AND EXISTS (SELECT 1 FROM albums a WHERE a.id = assets.album_id) AND EXISTS (SELECT 1 FROM asset_tags t WHERE t.album_id = assets.album_id AND t.asset_seq = assets.seq AND t.tag_id = ?)'
    const order = 'ORDER BY COALESCE(taken_at, added_at) DESC, album_id DESC, seq DESC'
    const rows = database
        .prepare(
            `SELECT global_id, album_id, seq, filename, kind, width, height, size,
                taken_at, added_at, deleted_at, favorite, COALESCE(taken_at, added_at) AS sort_value
             FROM assets WHERE ${where} ${order} LIMIT ${String(pageLimit + 1)}`,
        )
        .all(tagId)
    const total = database
        .prepare('SELECT COUNT(*) AS c FROM assets WHERE ' + where)
        .get(tagId) as {
        c: number
    }
    return { rows: rows.length, total: total.c }
}

/**
 * 单册资产分页查询（偏移分页 + 计数）。
 *
 * @param database 应用数据库
 * @param albumId 相册 ID
 * @param offset 偏移量
 * @returns 命中行数与总数
 */
function queryAlbumPage(
    database: SqlDatabase,
    albumId: string,
    offset: number,
): { rows: number; total: number } {
    const rows = database
        .prepare(
            `SELECT global_id, album_id, seq, filename, kind, width, height, size,
                taken_at, added_at, favorite, COALESCE(taken_at, added_at) AS sort_value
             FROM assets WHERE album_id = ? AND deleted_at IS NULL
             ORDER BY COALESCE(taken_at, added_at) DESC, seq DESC LIMIT ? OFFSET ?`,
        )
        .all(albumId, pageLimit + 1, offset)
    const total = database
        .prepare('SELECT COUNT(*) AS c FROM assets WHERE album_id = ? AND deleted_at IS NULL')
        .get(albumId) as { c: number }
    return { rows: rows.length, total: total.c }
}

/**
 * 运行基准度量。
 *
 * @param modules 引擎模块集合
 * @param dataDir 夹具数据根
 * @param assets 资产数
 * @param rounds 度量轮数
 * @returns 结果
 */
async function runBenchmark(
    modules: EngineModules,
    dataDir: string,
    assets: number,
    rounds: number,
): Promise<PerfResult> {
    const database = modules.openAppDatabase(join(dataDir, 'app.db'))
    try {
        const db = database as unknown as SqlDatabase
        const albumId = '000000000001'
        const tagId = 'b00000000001'
        const perAlbum = Math.ceil(assets / albumsCount)
        const deepOffset = Math.max(0, Math.floor(perAlbum / 2))
        const thumbSamples = (
            db
                .prepare(
                    'SELECT asset_seq FROM thumbs.thumb_index WHERE album_id = ? AND size = 256 AND asset_seq > 0 ORDER BY asset_seq LIMIT ?',
                )
                .all(albumId, thumbReadSamples) as { asset_seq: number }[]
        ).map((row) => row.asset_seq)
        const counts = db
            .prepare(
                'SELECT COUNT(*) AS total, SUM(CASE WHEN deleted_at IS NOT NULL THEN 1 ELSE 0 END) AS deleted, SUM(CASE WHEN kind = ? THEN 1 ELSE 0 END) AS videos FROM assets',
            )
            .get('video') as { total: number; deleted: number | null; videos: number | null }
        const metrics: Record<string, MetricSample> = {}
        metrics.libraryFirstPage = await measure(rounds, () => {
            queryLibraryFirstPage(db)
        })
        metrics.libraryTagFiltered = await measure(rounds, () => {
            queryLibraryTagFiltered(db, tagId)
        })
        metrics.albumFirstPage = await measure(rounds, () => {
            queryAlbumPage(db, albumId, 0)
        })
        metrics.albumDeepOffset = await measure(rounds, () => {
            queryAlbumPage(db, albumId, deepOffset)
        })
        metrics.globalTags = await measure(rounds, () => {
            modules.listGlobalTags(database)
        })
        metrics.albumTags = await measure(rounds, () => {
            modules.listTags(database, albumId)
        })
        metrics.thumbnailRandomRead = await measure(rounds, async () => {
            for (const seq of thumbSamples) {
                const data = await modules.getThumb(database, dataDir, albumId, seq, 256)
                if (data === null) {
                    throw new Error('合成缩略图读取失败：' + String(seq))
                }
            }
        })
        const cpuModel = cpus()[0]?.model ?? 'unknown'
        return {
            schemaVersion: 1,
            generatedAt: new Date().toISOString(),
            environment: {
                platform: process.platform,
                arch: process.arch,
                node: process.version,
                cpuModel,
                cpuCount: availableParallelism(),
                totalMemoryMb: Math.round(totalmem() / 1024 / 1024),
            },
            dataset: {
                assets,
                albums: albumsCount,
                tags: tagsCount,
                deleted: counts.deleted ?? 0,
                videos: counts.videos ?? 0,
            },
            rounds,
            metrics,
        }
    } finally {
        database.close()
    }
}

/**
 * 打印指标表。
 *
 * @param result 基准结果
 * @returns 无
 */
function printResult(result: PerfResult): void {
    console.log(
        '[perf] ' +
            String(result.dataset.assets) +
            ' 资产 / ' +
            String(result.dataset.albums) +
            ' 相册 / ' +
            String(result.dataset.tags) +
            ' 标签，' +
            String(result.rounds) +
            ' 轮中位数（' +
            result.environment.platform +
            '-' +
            result.environment.arch +
            '，' +
            result.environment.cpuModel +
            '）',
    )
    for (const [name, sample] of Object.entries(result.metrics)) {
        console.log(
            '  ' +
                name.padEnd(20) +
                String(sample.ms.toFixed(2)).padStart(9) +
                ' ms  (min ' +
                sample.minMs.toFixed(2) +
                ' / max ' +
                sample.maxMs.toFixed(2) +
                ')',
        )
    }
}

/**
 * 对比基线；返回回退项列表。
 *
 * @param current 当前结果
 * @param baseline 基线结果
 * @param tolerance 允许倍数
 * @returns 回退项说明
 */
export function compareBaseline(
    current: PerfResult,
    baseline: PerfResult,
    tolerance: number,
): string[] {
    const problems: string[] = []
    for (const [name, sample] of Object.entries(current.metrics)) {
        const base = baseline.metrics[name]
        if (!base) {
            console.warn('[perf] baseline missing metric ' + name + ', skipping comparison')
            continue
        }
        const limit = base.ms * tolerance + 5
        if (sample.ms > limit) {
            problems.push(
                name +
                    '：当前 ' +
                    sample.ms.toFixed(2) +
                    'ms 超过基线 ' +
                    base.ms.toFixed(2) +
                    'ms × ' +
                    String(tolerance) +
                    ' + 5ms 的阈值 ' +
                    limit.toFixed(2) +
                    'ms',
            )
        }
    }
    if (baseline.dataset.assets !== current.dataset.assets) {
        problems.push(
            '基线资产规模 ' +
                String(baseline.dataset.assets) +
                ' 与当前 ' +
                String(current.dataset.assets) +
                ' 不一致',
        )
    }
    return problems
}

/** 入口。 */
async function main(): Promise<void> {
    const args = parsePerfArgs(process.argv.slice(2))
    const { server, modules } = await loadEngineModules()
    try {
        let manifest = args.force ? null : readManifest(args.fixtureDir, args.assets)
        if (!manifest) {
            manifest = await generateFixture(modules, args.fixtureDir, args.assets)
        } else {
            console.log(
                '[perf] 复用已有夹具 ' +
                    args.fixtureDir +
                    '（' +
                    String(manifest.assets) +
                    ' 资产，' +
                    manifest.generatedAt +
                    '）',
            )
        }
        if (args.generateOnly) {
            return
        }
        const dataDir = join(args.fixtureDir, 'data')
        if (!statSync(dataDir).isDirectory()) {
            throw new Error('夹具数据目录不存在：' + dataDir)
        }
        const result = await runBenchmark(modules, dataDir, args.assets, args.rounds)
        printResult(result)
        if (args.jsonPath) {
            mkdirSync(dirname(args.jsonPath), { recursive: true })
            writeFileSync(args.jsonPath, JSON.stringify(result, null, 2) + '\n')
            console.log('[perf] result written to ' + args.jsonPath)
        }
        if (args.updateBaseline) {
            writeFileSync(args.baselinePath, JSON.stringify(result, null, 2) + '\n')
            console.log('[perf] baseline updated ' + args.baselinePath)
        }
        if (args.check) {
            if (!existsSync(args.baselinePath)) {
                console.error(
                    '[perf] 缺少基线文件 ' + args.baselinePath + '，先运行 --update-baseline',
                )
                process.exitCode = 1
                return
            }
            const baseline = JSON.parse(readFileSync(args.baselinePath, 'utf8')) as PerfResult
            const problems = compareBaseline(result, baseline, args.tolerance)
            if (problems.length > 0) {
                console.error('[perf] performance gate failed:')
                for (const problem of problems) {
                    console.error('  ' + problem)
                }
                process.exitCode = 1
                return
            }
            console.log(
                '[perf] performance gate passed (tolerance x' + String(args.tolerance) + ' + 5ms)',
            )
        }
    } finally {
        await server.close()
    }
}

// 直接执行脚本时运行入口；被测试导入时只暴露纯函数。
if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(import.meta.filename)) {
    await main()
}
