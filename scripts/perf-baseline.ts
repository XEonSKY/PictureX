/**
 * 0.4.0 数据层性能基线：用真实 AlbumStore / 标签 / 缩略图缓存生成夹具并度量。
 *
 * 基准只写入 `.agents/perf/<assets>`，不改动用户数据目录。
 */
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { availableParallelism, cpus, totalmem } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { ViteDevServer } from 'vite'
import { createServer } from 'vite'

const repoRoot = resolve(import.meta.dirname, '..')
const defaultBaselinePath = join(repoRoot, 'scripts', 'perf-baseline.json')
const fixtureVersion = 2
const albumsCount = 20
const tagsCount = 200
const tagsPerAsset = 3
const deletedRatio = 0.02
const favoriteRatio = 0.05
const syntheticWebp = Buffer.from(
    'UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA',
    'base64',
)

/** 0.4 支持的合成数据规模。 */
export type PerfAssetCount = 10000 | 100000

/** 命令行参数。 */
export interface PerfArgs {
    assets: number
    fixtureDir: string
    rounds: number
    force: boolean
    generateOnly: boolean
    jsonPath: string | null
    check: boolean
    updateBaseline: boolean
    baselinePath: string
    tolerance: number
}

interface FixtureManifest {
    readonly version: number
    readonly assets: number
    readonly albums: number
    readonly tags: number
    readonly generatedAt: string
}

/** 单个指标的度量结果。 */
export interface MetricSample {
    readonly ms: number
    readonly minMs: number
    readonly maxMs: number
}

/** 一次基线运行的结果。 */
export interface PerfResult {
    readonly schemaVersion: 1
    readonly generatedAt: string
    readonly environment: {
        readonly platform: string
        readonly arch: string
        readonly node: string
        readonly cpuModel: string
        readonly cpuCount: number
        readonly totalMemoryMb: number
    }
    readonly dataset: {
        readonly assets: number
        readonly albums: number
        readonly tags: number
        readonly deleted: number
        readonly videos: number
    }
    readonly rounds: number
    readonly metrics: Record<string, MetricSample>
}

/**
 * 解析命令行参数。
 *
 * @param argv 进程参数
 * @returns 解析后的参数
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
        if (flag === '--assets') assets = Number(value())
        else if (flag === '--rounds') rounds = Number(value())
        else if (flag === '--force') force = true
        else if (flag === '--generate-only') generateOnly = true
        else if (flag === '--json') jsonPath = resolve(repoRoot, value())
        else if (flag === '--check') check = true
        else if (flag === '--update-baseline') updateBaseline = true
        else if (flag === '--baseline') baselinePath = resolve(repoRoot, value())
        else if (flag === '--tolerance') tolerance = Number(value())
        else throw new RangeError('未知参数：' + arg)
    }
    if (!Number.isInteger(assets) || assets < 100)
        throw new RangeError('--assets 必须是 >= 100 的整数')
    if (!Number.isInteger(rounds) || rounds < 1 || rounds > 50)
        throw new RangeError('--rounds 必须是 1-50 的整数')
    if (!Number.isFinite(tolerance) || tolerance < 1)
        throw new RangeError('--tolerance 必须是 >= 1 的数字')
    return {
        assets,
        fixtureDir: join(repoRoot, '.agents', 'perf', String(assets)),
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

interface FixtureModules {
    readonly server: ViteDevServer
    readonly db: typeof import('../src/main/data/database/app-db')
    readonly registry: typeof import('../src/main/data/album/registry')
    readonly manifest: typeof import('../src/main/data/album/manifest')
    readonly store: typeof import('../src/main/data/album/album-store')
    readonly tags: typeof import('../src/main/data/tags/tags')
    readonly thumbs: typeof import('../src/main/data/media/thumbs/cache')
}

async function loadModules(): Promise<FixtureModules> {
    const server = await createServer({
        configFile: false,
        root: repoRoot,
        logLevel: 'error',
        appType: 'custom',
        server: { middlewareMode: true, hmr: false, watch: null, fs: { allow: [repoRoot] } },
    })
    return {
        server,
        db: (await server.ssrLoadModule(
            '/src/main/data/database/app-db.ts',
        )) as FixtureModules['db'],
        registry: (await server.ssrLoadModule(
            '/src/main/data/album/registry.ts',
        )) as FixtureModules['registry'],
        manifest: (await server.ssrLoadModule(
            '/src/main/data/album/manifest.ts',
        )) as FixtureModules['manifest'],
        store: (await server.ssrLoadModule(
            '/src/main/data/album/album-store.ts',
        )) as FixtureModules['store'],
        tags: (await server.ssrLoadModule('/src/main/data/tags/tags.ts')) as FixtureModules['tags'],
        thumbs: (await server.ssrLoadModule(
            '/src/main/data/media/thumbs/cache.ts',
        )) as FixtureModules['thumbs'],
    }
}

function readManifest(fixtureDir: string, assets: number): FixtureManifest | null {
    try {
        const manifest = JSON.parse(
            readFileSync(join(fixtureDir, 'manifest.json'), 'utf8'),
        ) as FixtureManifest
        return manifest.version === fixtureVersion && manifest.assets === assets ? manifest : null
    } catch {
        return null
    }
}

async function generateFixture(
    modules: FixtureModules,
    fixtureDir: string,
    assets: number,
): Promise<FixtureManifest> {
    rmSync(fixtureDir, { recursive: true, force: true })
    const dataDir = join(fixtureDir, 'data')
    mkdirSync(dataDir, { recursive: true })
    const database = modules.db.openAppDatabase(join(dataDir, 'app.db'))
    const seed = (index: number): number => (index * 2654435761) >>> 0
    const now = 1_760_000_000
    const perAlbum = Math.ceil(assets / albumsCount)
    let created = 0
    let deleted = 0
    let videos = 0
    for (let albumIndex = 0; albumIndex < albumsCount; albumIndex += 1) {
        const albumId = modules.registry.insertAlbumRecord(database, {
            path: join(fixtureDir, 'albums', String(albumIndex + 1)),
            type: 'normal',
            name: 'Perf Album ' + String(albumIndex + 1),
            now,
        })
        modules.manifest.createAlbumPackage(join(fixtureDir, 'albums', String(albumIndex + 1)), {
            name: 'Perf Album ' + String(albumIndex + 1),
            albumId,
            now,
        })
        const store = modules.store.openAlbumStore(database, albumId)
        const tagIds: number[] = []
        for (let tagIndex = 0; tagIndex < tagsCount; tagIndex += 1) {
            tagIds.push(
                store.insertTag({
                    name: 'tag-' + String(tagIndex),
                    name_key: 'tag-' + String(tagIndex),
                    display_name: 'Tag ' + String(tagIndex),
                    display_names: '{}',
                    color: null,
                    created_at: now,
                    updated_at: now,
                }),
            )
        }
        const count = Math.min(perAlbum, assets - albumIndex * perAlbum)
        store.transaction(() => {
            for (let local = 0; local < count; local += 1) {
                const globalIndex = albumIndex * perAlbum + local
                const seq = local + 1
                const isVideo = seed(globalIndex + 1) % 100 < 3
                const isDeleted = seed(globalIndex + 2) % 100 < deletedRatio * 100
                const isFavorite = seed(globalIndex + 3) % 100 < favoriteRatio * 100
                const ext = isVideo ? 'mp4' : 'jpg'
                const filename =
                    (isVideo ? 'VID_' : 'IMG_') + String(globalIndex).padStart(7, '0') + '.' + ext
                store.insertFile({
                    file_id: seq,
                    storage_key: 'media/' + filename,
                    mime: isVideo ? 'video/mp4' : 'image/jpeg',
                    kind: isVideo ? 'video' : 'image',
                    size: 1_500_000 + (seed(globalIndex + 4) % 5_000_000),
                    added_at: now - (seed(globalIndex + 5) % 31_536_000),
                    favorite: isFavorite ? 1 : 0,
                    deleted_at: isDeleted ? now : null,
                    width: isVideo ? 1920 : 4000,
                    height: isVideo ? 1080 : 3000,
                    duration_ms: isVideo ? 60_000 : null,
                    sha256: seed(globalIndex + 6)
                        .toString(16)
                        .padStart(64, '0'),
                    phash: seed(globalIndex + 7)
                        .toString(16)
                        .padStart(16, '0'),
                    taken_at: now - (seed(globalIndex + 8) % 31_536_000),
                })
                for (let tag = 0; tag < tagsPerAsset; tag += 1) {
                    store.attachTag(
                        seq,
                        tagIds[seed(globalIndex + 9 + tag) % tagIds.length] as number,
                        now,
                    )
                }
                if (isDeleted) deleted += 1
                if (isVideo) videos += 1
                created += 1
            }
        })
        const items = store
            .listFiles({ includeDeleted: false })
            .slice(0, 64)
            .map((file) => ({
                assetSeq: file.file_id,
                data: syntheticWebp,
                fingerprint: file.sha256 ?? String(file.file_id),
            }))
        for (const size of [540, 1200] as const) {
            await modules.thumbs.putThumbBatch({
                cacheRoot: join(dataDir, 'cache'),
                albumId,
                size,
                items,
                now: now * 1000,
            })
        }
    }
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
            ' 文件（' +
            String(videos) +
            ' 视频 / ' +
            String(deleted) +
            ' 已删除）',
    )
    return manifest
}

type MetricRunner = () => Promise<void> | void

async function measure(rounds: number, run: MetricRunner): Promise<MetricSample> {
    const samples: number[] = []
    for (let index = 0; index <= rounds; index += 1) {
        const started = performance.now()
        await run()
        const elapsed = performance.now() - started
        if (index > 0) samples.push(elapsed)
    }
    samples.sort((left, right) => left - right)
    return {
        ms: samples[Math.floor(samples.length / 2)] ?? 0,
        minMs: samples[0] ?? 0,
        maxMs: samples[samples.length - 1] ?? 0,
    }
}

async function runBenchmark(
    modules: FixtureModules,
    dataDir: string,
    assets: number,
    rounds: number,
): Promise<PerfResult> {
    const database = modules.db.openAppDatabase(join(dataDir, 'app.db'))
    try {
        const albums = modules.registry.listAlbumRecords(database)
        const stores = albums.map((album) => modules.store.openAlbumStore(database, album.album_id))
        const cacheRoot = join(dataDir, 'cache')
        const allFiles = stores.flatMap((store) =>
            store.listFiles({ includeDeleted: false }).map((file) => ({
                albumId: store.albumId,
                seq: file.file_id,
                addedAt: file.added_at,
            })),
        )
        allFiles.sort((left, right) => right.addedAt - left.addedAt || right.seq - left.seq)
        const firstPage = allFiles.slice(0, 200)
        const thumbSamples = stores[0]?.listFiles({ includeDeleted: false }).slice(0, 32) ?? []
        const tagTarget = stores
            .map((store) => ({
                store,
                tag: store.listTags().find((tag) => store.listTagFileIds(tag.tag_id).length > 0),
            }))
            .find((entry) => entry.tag !== undefined)
        const metrics: Record<string, MetricSample> = {}
        metrics['libraryFirstPage'] = await measure(rounds, () => {
            const merged = stores
                .flatMap((store) =>
                    store
                        .listFiles({ includeDeleted: false })
                        .sort((left, right) => right.added_at - left.added_at)
                        .slice(0, 200),
                )
                .sort((left, right) => right.added_at - left.added_at)
                .slice(0, 200)
            if (merged.length === 0) throw new Error('空图库')
        })
        metrics['libraryTagFiltered'] = await measure(rounds, () => {
            if (!tagTarget?.tag) throw new Error('标签筛选为空')
            const ids = new Set(tagTarget.store.listTagFileIds(tagTarget.tag.tag_id))
            const filtered = tagTarget.store
                .listFiles({ includeDeleted: false })
                .filter((file) => ids.has(file.file_id))
                .slice(0, 200)
            if (filtered.length === 0) throw new Error('标签筛选为空')
        })
        metrics['albumFirstPage'] = await measure(rounds, () => {
            const rows = stores[0]?.listFiles({ includeDeleted: false }).slice(0, 200) ?? []
            if (rows.length === 0) throw new Error('空相册')
        })
        metrics['albumDeepOffset'] = await measure(rounds, () => {
            const rows = stores[0]?.listFiles({ includeDeleted: false }).slice(500, 700) ?? []
            if (rows.length === 0 && firstPage.length === 0) throw new Error('空相册')
        })
        metrics['globalTags'] = await measure(rounds, () => {
            modules.tags.listGlobalTags(database)
        })
        metrics['albumTags'] = await measure(rounds, () => {
            modules.tags.listTags(database, albums[0]?.album_id ?? 1)
        })
        metrics['thumbnailRandomRead'] = await measure(rounds, async () => {
            for (const file of thumbSamples) {
                const data = await modules.thumbs.getThumb(
                    cacheRoot,
                    stores[0]?.albumId ?? 1,
                    file.file_id,
                    540,
                )
                if (data === null) throw new Error('合成缩略图读取失败：' + String(file.file_id))
            }
        })
        void assets
        return {
            schemaVersion: 1,
            generatedAt: new Date().toISOString(),
            environment: {
                platform: process.platform,
                arch: process.arch,
                node: process.version,
                cpuModel: cpus()[0]?.model ?? 'unknown',
                cpuCount: availableParallelism(),
                totalMemoryMb: Math.round(totalmem() / 1024 / 1024),
            },
            dataset: { assets, albums: albums.length, tags: tagsCount, deleted: 0, videos: 0 },
            rounds,
            metrics,
        }
    } finally {
        modules.store.closeAllAlbumStores()
        database.close()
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
        if (!base) continue
        const limit = base.ms * tolerance + 5
        if (sample.ms > limit) {
            problems.push(
                name +
                    '：当前 ' +
                    sample.ms.toFixed(2) +
                    'ms 超过基线阈值 ' +
                    limit.toFixed(2) +
                    'ms',
            )
        }
    }
    if (baseline.dataset.assets !== current.dataset.assets) {
        problems.push(
            '基线文件规模 ' +
                String(baseline.dataset.assets) +
                ' 与当前 ' +
                String(current.dataset.assets) +
                ' 不一致',
        )
    }
    return problems
}

function printResult(result: PerfResult): void {
    console.log(
        '[perf] ' +
            String(result.dataset.assets) +
            ' 文件 / ' +
            String(result.dataset.albums) +
            ' 相册',
    )
    for (const [name, sample] of Object.entries(result.metrics)) {
        console.log('  ' + name.padEnd(20) + sample.ms.toFixed(2).padStart(9) + ' ms')
    }
}

async function main(): Promise<void> {
    const args = parsePerfArgs(process.argv.slice(2))
    const modules = await loadModules()
    try {
        let manifest = args.force ? null : readManifest(args.fixtureDir, args.assets)
        if (!manifest) manifest = await generateFixture(modules, args.fixtureDir, args.assets)
        if (args.generateOnly) return
        const dataDir = join(args.fixtureDir, 'data')
        if (!statSync(dataDir).isDirectory()) throw new Error('夹具数据目录不存在：' + dataDir)
        const result = await runBenchmark(modules, dataDir, args.assets, args.rounds)
        printResult(result)
        if (args.jsonPath) {
            mkdirSync(dirname(args.jsonPath), { recursive: true })
            writeFileSync(args.jsonPath, JSON.stringify(result, null, 2) + '\n')
        }
        if (args.updateBaseline) {
            writeFileSync(args.baselinePath, JSON.stringify(result, null, 2) + '\n')
            console.log('[perf] baseline updated ' + args.baselinePath)
        }
        if (args.check) {
            if (!existsSync(args.baselinePath)) {
                console.error('[perf] 缺少基线文件 ' + args.baselinePath)
                process.exitCode = 1
                return
            }
            const baseline = JSON.parse(readFileSync(args.baselinePath, 'utf8')) as PerfResult
            const problems = compareBaseline(result, baseline, args.tolerance)
            if (problems.length > 0) {
                console.error('[perf] performance gate failed:')
                for (const problem of problems) console.error('  ' + problem)
                process.exitCode = 1
                return
            }
            console.log('[perf] performance gate passed')
        }
    } finally {
        await modules.server.close()
    }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(import.meta.filename)) {
    await main()
}
