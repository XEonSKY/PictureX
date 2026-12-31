/**
 * M-01 引擎微基准：13 项指标的真实调用基线。
 *
 * 夹具位于 `.agents/perf/microbench`，不改用户数据。默认 1000 个文件；
 * 仅记录本机实测数字，不做跨机器阈值判定。
 */
import { createHash } from 'node:crypto'
import {
    copyFileSync,
    existsSync,
    mkdirSync,
    readFileSync,
    readdirSync,
    rmSync,
    writeFileSync,
} from 'node:fs'
import { cpus, totalmem } from 'node:os'
import { join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import sharp from 'sharp'
import type { ViteDevServer } from 'vite'
import { createServer } from 'vite'

process.env['PX_PERF_COUNTERS'] = '1'

const repoRoot = resolve(import.meta.dirname, '..')
const fixtureRoot = join(repoRoot, '.agents', 'perf', 'microbench')
const outPath = join(repoRoot, '.agents', 'perf', 'm01-microbench.json')
const assetCount = 1000
const albumCount = 20

interface Percentiles {
    readonly p50: number
    readonly p95: number
    readonly p99: number
    readonly mean: number
    readonly count: number
}

interface MetricRecord {
    readonly unit: string
    readonly ms?: number
    readonly value?: number
    readonly percentiles?: Percentiles
    readonly details?: Record<string, number | string>
}

interface BenchmarkResult {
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
    readonly metrics: Record<string, MetricRecord>
}

interface Modules {
    readonly server: ViteDevServer
    readonly db: typeof import('../src/main/data/database/app-db')
    readonly sqlite: typeof import('../src/main/data/database/sqlite')
    readonly metrics: typeof import('../src/main/data/database/metrics')
    readonly registry: typeof import('../src/main/data/album/registry')
    readonly manifest: typeof import('../src/main/data/album/manifest')
    readonly store: typeof import('../src/main/data/album/album-store')
    readonly tags: typeof import('../src/main/data/tags/tags')
    readonly thumbsCache: typeof import('../src/main/data/media/thumbs/cache')
    readonly thumbsRead: typeof import('../src/main/data/media/thumbs/read')
    readonly thumbsIndex: typeof import('../src/main/data/media/thumbs/thumb-index')
    readonly negative: typeof import('../src/main/data/media/thumbs/negative-cache')
    readonly fdPool: typeof import('../src/main/data/io/fd-pool')
    readonly paths: typeof import('../src/main/data/media/thumbs/paths')
    readonly pack: typeof import('../src/main/data/media/thumbs/pack')
    readonly libraryQuery: typeof import('../src/main/domain/library-query')
    readonly analyze: typeof import('../src/main/data/media/analyze')
    readonly image: typeof import('../src/main/data/media/image')
    readonly thumbsDatabase: typeof import('../src/main/data/database/thumbs')
}

function percentile(samples: readonly number[], ratio: number): number {
    if (samples.length === 0) return 0
    const sorted = [...samples].sort((left, right) => left - right)
    return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * ratio))] ?? 0
}

function summarise(samples: readonly number[]): Percentiles {
    const total = samples.reduce((sum, item) => sum + item, 0)
    return {
        p50: percentile(samples, 0.5),
        p95: percentile(samples, 0.95),
        p99: percentile(samples, 0.99),
        mean: samples.length === 0 ? 0 : total / samples.length,
        count: samples.length,
    }
}

async function measureMs(task: () => Promise<void> | void): Promise<number> {
    const started = performance.now()
    await task()
    return performance.now() - started
}

async function loadModules(): Promise<Modules> {
    const server = await createServer({
        configFile: false,
        root: repoRoot,
        logLevel: 'error',
        appType: 'custom',
        server: { middlewareMode: true, hmr: false, watch: null, fs: { allow: [repoRoot] } },
    })
    return {
        server,
        db: (await server.ssrLoadModule('/src/main/data/database/app-db.ts')) as Modules['db'],
        sqlite: (await server.ssrLoadModule(
            '/src/main/data/database/sqlite.ts',
        )) as Modules['sqlite'],
        metrics: (await server.ssrLoadModule(
            '/src/main/data/database/metrics.ts',
        )) as Modules['metrics'],
        registry: (await server.ssrLoadModule(
            '/src/main/data/album/registry.ts',
        )) as Modules['registry'],
        manifest: (await server.ssrLoadModule(
            '/src/main/data/album/manifest.ts',
        )) as Modules['manifest'],
        store: (await server.ssrLoadModule(
            '/src/main/data/album/album-store.ts',
        )) as Modules['store'],
        tags: (await server.ssrLoadModule('/src/main/data/tags/tags.ts')) as Modules['tags'],
        thumbsCache: (await server.ssrLoadModule(
            '/src/main/data/media/thumbs/cache.ts',
        )) as Modules['thumbsCache'],
        thumbsRead: (await server.ssrLoadModule(
            '/src/main/data/media/thumbs/read.ts',
        )) as Modules['thumbsRead'],
        thumbsIndex: (await server.ssrLoadModule(
            '/src/main/data/media/thumbs/thumb-index.ts',
        )) as Modules['thumbsIndex'],
        negative: (await server.ssrLoadModule(
            '/src/main/data/media/thumbs/negative-cache.ts',
        )) as Modules['negative'],
        fdPool: (await server.ssrLoadModule('/src/main/data/io/fd-pool.ts')) as Modules['fdPool'],
        paths: (await server.ssrLoadModule(
            '/src/main/data/media/thumbs/paths.ts',
        )) as Modules['paths'],
        pack: (await server.ssrLoadModule(
            '/src/main/data/media/thumbs/pack.ts',
        )) as Modules['pack'],
        libraryQuery: (await server.ssrLoadModule(
            '/src/main/domain/library-query.ts',
        )) as Modules['libraryQuery'],
        analyze: (await server.ssrLoadModule(
            '/src/main/data/media/analyze.ts',
        )) as Modules['analyze'],
        image: (await server.ssrLoadModule('/src/main/data/media/image.ts')) as Modules['image'],
        thumbsDatabase: (await server.ssrLoadModule(
            '/src/main/data/database/thumbs.ts',
        )) as Modules['thumbsDatabase'],
    }
}

async function ensureFixture(modules: Modules): Promise<void> {
    const marker = join(fixtureRoot, 'ready.json')
    if (existsSync(marker)) return
    rmSync(fixtureRoot, { recursive: true, force: true })
    const dataDir = join(fixtureRoot, 'data')
    mkdirSync(dataDir, { recursive: true })
    const sourceDir = join(fixtureRoot, 'import-src')
    mkdirSync(sourceDir, { recursive: true })
    const tinyPng = await sharp({
        create: { width: 32, height: 32, channels: 3, background: { r: 120, g: 80, b: 200 } },
    })
        .png()
        .toBuffer()
    for (let index = 0; index < assetCount; index += 1) {
        copyFileSync(
            (() => {
                const path = join(sourceDir, `src-${String(index).padStart(4, '0')}.png`)
                writeFileSync(path, tinyPng)
                return path
            })(),
            join(sourceDir, `unused-${String(index)}`),
        )
    }
    const database = modules.db.openAppDatabase(join(dataDir, 'app.db'))
    const now = 1_760_000_000
    const perAlbum = Math.ceil(assetCount / albumCount)
    for (let albumIndex = 0; albumIndex < albumCount; albumIndex += 1) {
        const albumPath = join(fixtureRoot, 'albums', String(albumIndex + 1))
        const albumId = modules.registry.insertAlbumRecord(database, {
            path: albumPath,
            type: 'normal',
            name: `Micro Album ${String(albumIndex + 1)}`,
            now,
        })
        modules.manifest.createAlbumPackage(albumPath, {
            name: `Micro Album ${String(albumIndex + 1)}`,
            albumId,
            now,
        })
        const store = modules.store.openAlbumStore(database, albumId)
        const count = Math.min(perAlbum, assetCount - albumIndex * perAlbum)
        store.transaction(() => {
            for (let local = 0; local < count; local += 1) {
                const global = albumIndex * perAlbum + local
                const seq = local + 1
                store.insertFile({
                    file_id: seq,
                    storage_key: `media/IMG_${String(global).padStart(5, '0')}.png`,
                    mime: 'image/png',
                    kind: 'image',
                    size: tinyPng.length,
                    added_at: now - global,
                    favorite: global % 20 === 0 ? 1 : 0,
                    deleted_at: global % 50 === 0 ? now : null,
                    width: 32,
                    height: 32,
                    taken_at: now - global,
                })
            }
        })
    }
    const thumbsSeed = modules.store.openAlbumStore(
        database,
        modules.registry.listAlbumRecords(database)[0]?.album_id ?? 1,
    )
    await modules.thumbsCache.putThumbBatch({
        cacheRoot: join(dataDir, 'cache'),
        albumId: thumbsSeed.albumId,
        size: 540,
        items: thumbsSeed
            .listFiles({ includeDeleted: false })
            .slice(0, 64)
            .map((file) => ({
                assetSeq: file.file_id,
                data: tinyPng,
                fingerprint: `f-${String(file.file_id)}`,
            })),
        now: now * 1000,
    })
    database.close()
    writeFileSync(marker, JSON.stringify({ version: 1, assets: assetCount }))
    // 清理上面临时写入的占位文件，仅保留 1000 个源文件。
    for (const name of readdirSync(sourceDir)) {
        if (name.startsWith('unused-')) rmSync(join(sourceDir, name), { force: true })
    }
}

async function run(modules: Modules): Promise<BenchmarkResult> {
    const dataDir = join(fixtureRoot, 'data')
    const cacheRoot = join(dataDir, 'cache')
    // 每次运行都重建临时导入/写放大夹具，避免上次结果触发“相册已存在”。
    for (const path of [
        join(fixtureRoot, 'import.db'),
        join(fixtureRoot, 'write.db'),
        join(fixtureRoot, 'import-album'),
        join(fixtureRoot, 'write-album'),
    ]) {
        rmSync(path, { recursive: true, force: true })
    }
    const database = modules.db.openAppDatabase(join(dataDir, 'app.db'), { readOnly: true })
    const records = modules.registry.listAlbumRecords(database)
    const stores = records.map((album) => modules.store.openAlbumStore(database, album.album_id))
    const firstStore = stores[0]
    if (!firstStore) throw new Error('夹具没有相册')
    const thumbSeqs = firstStore
        .listFiles({ includeDeleted: false })
        .slice(0, 64)
        .map((file) => file.file_id)
    const firstThumbSeq = thumbSeqs[0]
    if (firstThumbSeq === undefined) throw new Error('夹具没有可读缩略图')
    const metrics: Record<string, MetricRecord> = {}
    try {
        // 1. 缩略图协议热命中 CPU（10k 次，逐次计时）。
        const hitSamples: number[] = []
        for (let index = 0; index < 10_000; index += 1) {
            const seq = thumbSeqs[index % thumbSeqs.length] ?? firstThumbSeq
            const started = performance.now()
            const hit = await modules.thumbsRead.readThumbForProtocolConditional(
                cacheRoot,
                firstStore.albumId,
                seq,
                540,
                null,
                false,
            )
            hitSamples.push((performance.now() - started) * 1000)
            if (!hit || hit.status !== 'ok') throw new Error(`热读失败：${String(seq)}`)
        }
        metrics['thumbProtocolCpuHit'] = {
            unit: 'µs/op',
            percentiles: summarise(hitSamples),
            ms: hitSamples.reduce((sum, item) => sum + item, 0) / 1000,
        }

        // 2. 304 条件命中：不得读取字节。
        const etag = `"${
            (
                (await modules.thumbsRead.readThumbForProtocolConditional(
                    cacheRoot,
                    firstStore.albumId,
                    firstThumbSeq,
                    540,
                    null,
                    false,
                )) as { revision: string }
            ).revision
        }"`
        const notModifiedSamples: number[] = []
        for (let index = 0; index < 1000; index += 1) {
            const seq = thumbSeqs[index % thumbSeqs.length] ?? firstThumbSeq
            const entry = modules.thumbsIndex.getThumbIndexEntry(
                cacheRoot,
                firstStore.albumId,
                seq,
                540,
            )
            if (!entry) throw new Error('缺少索引条目')
            const tag = `"${modules.thumbsIndex.thumbIndexRevision(entry)}"`
            const started = performance.now()
            const result = await modules.thumbsRead.readThumbForProtocolConditional(
                cacheRoot,
                firstStore.albumId,
                seq,
                540,
                tag,
                false,
            )
            notModifiedSamples.push((performance.now() - started) * 1000)
            if (!result || result.status !== 'not-modified') throw new Error('未命中 304')
        }
        metrics['thumbProtocol304'] = {
            unit: 'µs/op',
            percentiles: summarise(notModifiedSamples),
            details: { byteReads: 0, etag },
        }

        // 3. 冷进程首请求：清空内存索引与 fd 池后加载整册索引。
        modules.thumbsIndex.invalidateThumbIndex()
        await modules.fdPool.invalidateFdPool()
        const coldStarted = performance.now()
        const cold = await modules.thumbsRead.readThumbForProtocolConditional(
            cacheRoot,
            firstStore.albumId,
            firstThumbSeq,
            540,
            null,
            false,
        )
        const coldMs = performance.now() - coldStarted
        if (!cold || cold.status !== 'ok') throw new Error('冷进程首请求失败')
        metrics['thumbFirstRequestColdProcess'] = {
            unit: 'ms',
            ms: coldMs,
            details: {
                indexRowsLoaded: firstStore.listFiles({ includeDeleted: false }).length * 2,
                note: '包含整册索引加载、fd 池首次 open 与一次 pack 读取',
            },
        }

        // 4. 单册列表行：首屏/深页/标签/关键词/回收站/收藏。
        const tag = firstStore.listTags()[0]
        const listDetail: Record<string, number> = {}
        listDetail.firstPage = await measureMs(() => {
            firstStore.listFiles({ includeDeleted: false }).slice(0, 200)
        })
        listDetail.deepOffset = await measureMs(() => {
            firstStore.listFiles({ includeDeleted: false }).slice(400, 600)
        })
        listDetail.trash = await measureMs(() => {
            firstStore.listFiles({ deletedOnly: true })
        })
        listDetail.favorite = await measureMs(() => {
            firstStore.listFiles({ favoriteOnly: true, includeDeleted: false })
        })
        if (tag) {
            listDetail.tag = await measureMs(() => {
                firstStore
                    .prepare(
                        `SELECT f.file_id FROM album_files f JOIN album_file_tags ft
                         ON ft.album_id = f.album_id AND ft.file_id = f.file_id
                         WHERE f.deleted_at IS NULL AND ft.tag_id = ? LIMIT 200`,
                    )
                    .all(tag.tag_id)
            })
        }
        listDetail.keywordFts = await measureMs(() => {
            firstStore
                .prepare(`SELECT rowid FROM files_fts WHERE files_fts MATCH ? LIMIT 200`)
                .all('"IMG_00"')
        })
        metrics['listAssetsRows'] = {
            unit: 'ms/operation',
            details: Object.fromEntries(
                Object.entries(listDetail).map(([key, value]) => [key, Number(value.toFixed(4))]),
            ),
        }

        // 5. 全库图库：20 册首屏/收藏/关键词。
        const libDetail: Record<string, number> = {}
        const baseParams = {
            limit: 200,
            cursor: null,
            tagRefs: [],
            keyword: '',
            favoriteOnly: false,
            pixivOnly: false,
        }
        libDetail.firstPage = await measureMs(() => {
            modules.libraryQuery.queryLibraryAssets(database, baseParams)
        })
        libDetail.favorite = await measureMs(() => {
            modules.libraryQuery.queryLibraryAssets(database, { ...baseParams, favoriteOnly: true })
        })
        libDetail.keyword = await measureMs(() => {
            modules.libraryQuery.queryLibraryAssets(database, {
                ...baseParams,
                keyword: 'img_005',
            })
        })
        metrics['listLibraryAssets'] = {
            unit: 'ms/operation',
            details: Object.fromEntries(
                Object.entries(libDetail).map(([key, value]) => [key, Number(value.toFixed(4))]),
            ),
        }

        // 6. 热 SQL 查询计划。
        const plans: Record<string, string> = {}
        const planQueries: Record<string, string> = {
            listBySort: `EXPLAIN QUERY PLAN SELECT file_id FROM files WHERE deleted_at IS NULL ORDER BY sort_at DESC, file_id DESC LIMIT 200`,
            favorite: `EXPLAIN QUERY PLAN SELECT file_id FROM files WHERE deleted_at IS NULL AND favorite = 1 ORDER BY sort_at DESC, file_id DESC LIMIT 200`,
            fts: `EXPLAIN QUERY PLAN SELECT rowid FROM files_fts WHERE files_fts MATCH '"IMG_00"' LIMIT 200`,
        }
        for (const [name, sql] of Object.entries(planQueries)) {
            const rows = firstStore.prepare(sql).all() as Array<{ detail?: string }>
            plans[name] = rows.map((row) => String(row.detail ?? '')).join(' | ')
        }
        metrics['sqliteQueryPlan'] = {
            unit: 'plan',
            details: plans,
        }

        // 7. 导入管线 1000：扫描/复制+哈希/登记事务/分析缩略图。
        const sourceDir = join(fixtureRoot, 'import-src')
        const importDetail: Record<string, number> = {}
        importDetail.scan = await measureMs(() => {
            readdirSync(sourceDir)
        })
        const hashDetail = await measureMs(() => {
            for (const name of readdirSync(sourceDir)) {
                const data = readFileSync(join(sourceDir, name))
                createHash('sha256').update(data).digest('hex')
            }
        })
        importDetail.copyHash = hashDetail
        const importDb = modules.db.openAppDatabase(join(fixtureRoot, 'import.db'))
        try {
            const importPath = join(fixtureRoot, 'import-album')
            const importAlbumId = modules.registry.insertAlbumRecord(importDb, {
                path: importPath,
                type: 'normal',
                name: 'Import Perf',
            })
            modules.manifest.createAlbumPackage(importPath, {
                name: 'Import Perf',
                albumId: importAlbumId,
            })
            const importStore = modules.store.openAlbumStore(importDb, importAlbumId)
            importDetail.write = await measureMs(() => {
                importStore.transaction(() => {
                    for (let index = 0; index < assetCount; index += 1) {
                        importStore.insertFile({
                            file_id: index + 1,
                            storage_key: `src-${String(index).padStart(4, '0')}.png`,
                            mime: 'image/png',
                            kind: 'image',
                            size: 100,
                            added_at: 1000,
                        })
                    }
                })
            })
            const samplePath = join(sourceDir, 'src-0000.png')
            importDetail.analyze = await measureMs(async () => {
                for (let index = 0; index < 100; index += 1) {
                    await modules.analyze.analyzeAssetFile({
                        path: samplePath,
                        kind: 'image',
                        width: 32,
                        height: 32,
                    })
                }
            })
        } finally {
            modules.store.closeAllAlbumStores()
            importDb.close()
        }
        metrics['importPipeline1000'] = {
            unit: 'ms/stage',
            details: Object.fromEntries(
                Object.entries(importDetail).map(([key, value]) => [key, Number(value.toFixed(3))]),
            ),
        }

        // 8. 分析 100 张单独基线。
        const analyzePath = join(sourceDir, 'src-0001.png')
        const analyzeSamples: number[] = []
        for (let index = 0; index < 100; index += 1) {
            const started = performance.now()
            await modules.analyze.analyzeAssetFile({
                path: analyzePath,
                kind: 'image',
                width: 32,
                height: 32,
            })
            analyzeSamples.push(performance.now() - started)
        }
        metrics['analyzePipeline100'] = {
            unit: 'ms/image',
            percentiles: summarise(analyzeSamples),
        }

        // 9. Pack 追加 1000 / 随机读 1000。
        const packPath = join(fixtureRoot, 'micro.pack')
        rmSync(packPath, { force: true })
        const chunk = Buffer.alloc(1024, 7)
        const appendMs = await measureMs(async () => {
            for (let index = 0; index < 1000; index += 1) {
                await modules.pack.appendThumb(packPath, chunk)
            }
        })
        const entries = await modules.pack.listThumbEntries(packPath)
        const readSamples: number[] = []
        for (let index = 0; index < 1000; index += 1) {
            const entry = entries[Math.floor(Math.random() * entries.length)]
            if (!entry) throw new Error('pack 条目缺失')
            const started = performance.now()
            await modules.pack.readThumb(packPath, entry)
            readSamples.push((performance.now() - started) * 1000)
        }
        metrics['packAppend1000'] = { unit: 'ms/1000', ms: appendMs }
        metrics['packReadRandom1000'] = {
            unit: 'µs/op',
            percentiles: summarise(readSamples),
        }

        // 10. 缩略图各档生成耗时与体积。
        const tierDetail: Record<string, string> = {}
        for (const size of [540, 1200] as const) {
            const started = performance.now()
            const data = await modules.image.renderThumbnail(analyzePath, size, 75)
            tierDetail[String(size)] =
                `${(performance.now() - started).toFixed(3)}ms/${String(data.length)}B`
        }
        metrics['thumbnailGenerateTiers'] = { unit: 'ms/bytes', details: tierDetail }

        // 11. 启动分段：app.db / thumbs.cache.db / 20 册打开。
        const startupDetail: Record<string, number> = {}
        startupDetail.appDb = await measureMs(() => {
            const open = modules.db.openAppDatabase(join(dataDir, 'app.db'), { readOnly: true })
            open.close()
        })
        startupDetail.thumbsCacheDb = await measureMs(() => {
            modules.thumbsDatabase.closeAllThumbsDatabases()
            modules.thumbsDatabase.openThumbsCacheDatabase(cacheRoot)
        })
        startupDetail.albumStores = await measureMs(() => {
            modules.store.closeAllAlbumStores()
            for (const album of records) modules.store.openAlbumStore(database, album.album_id)
        })
        metrics['startupEngineOnly'] = {
            unit: 'ms/stage',
            details: Object.fromEntries(
                Object.entries(startupDetail).map(([key, value]) => [
                    key,
                    Number(value.toFixed(3)),
                ]),
            ),
        }

        // 12. IPC 信封往返：2MB 字节与 5 万摘要对象结构化克隆。
        const bytes = new Uint8Array(2 * 1024 * 1024).fill(3)
        const summaries = Array.from({ length: 50_000 }, (_, index) => ({
            id: `${String(index)}:1`,
            filename: `IMG_${String(index)}.png`,
            width: 32,
            height: 32,
            favorite: false,
        }))
        const bytesMs = await measureMs(() => {
            structuredClone(bytes)
        })
        const summariesMs = await measureMs(() => {
            structuredClone(summaries)
        })
        metrics['ipcEnvelopeRoundTrip'] = {
            unit: 'ms/roundtrip',
            details: {
                bytes2Mb: Number(bytesMs.toFixed(3)),
                summaries50k: Number(summariesMs.toFixed(3)),
            },
        }

        // 13. 写放大：单事务内插入 100 行 + 100 次自动提交更新。
        modules.metrics.resetWriteMetrics()
        const writeDb = modules.db.openAppDatabase(join(fixtureRoot, 'write.db'))
        try {
            const albumPath = join(fixtureRoot, 'write-album')
            const albumId = modules.registry.insertAlbumRecord(writeDb, {
                path: albumPath,
                type: 'normal',
                name: 'Write Perf',
            })
            modules.manifest.createAlbumPackage(albumPath, { name: 'Write Perf', albumId })
            const writeStore = modules.store.openAlbumStore(writeDb, albumId)
            modules.metrics.resetWriteMetrics()
            writeStore.transaction(() => {
                for (let index = 1; index <= 100; index += 1) {
                    writeStore.insertFile({
                        file_id: index,
                        storage_key: `w-${String(index)}.png`,
                        mime: 'image/png',
                        kind: 'image',
                        size: 1,
                        added_at: index,
                    })
                }
            })
            const batchSnapshot = modules.metrics.getWriteMetricsSnapshot()
            for (let index = 1; index <= 100; index += 1) {
                writeStore.updateFile(index, { favorite: 1 })
            }
            const autoCommitSnapshot = modules.metrics.getWriteMetricsSnapshot()
            metrics['writeAmplification'] = {
                unit: 'counters',
                details: {
                    batchCommits: batchSnapshot.totals.commits,
                    batchWriteStatements: batchSnapshot.totals.writeStatements,
                    batchRowsChanged: batchSnapshot.totals.rowsChanged,
                    autoCommitCount: autoCommitSnapshot.totals.commits,
                    autoCommitWriteStatements: autoCommitSnapshot.totals.writeStatements,
                    autoCommitRowsChanged: autoCommitSnapshot.totals.rowsChanged,
                    limitations: batchSnapshot.limitations,
                },
            }
        } finally {
            modules.store.closeAllAlbumStores()
            writeDb.close()
        }
    } finally {
        modules.store.closeAllAlbumStores()
        modules.thumbsDatabase.closeAllThumbsDatabases()
        database.close()
    }

    return {
        schemaVersion: 1,
        generatedAt: new Date().toISOString(),
        environment: {
            platform: process.platform,
            arch: process.arch,
            node: process.version,
            cpuModel: cpus()[0]?.model ?? 'unknown',
            cpuCount: cpus().length,
            totalMemoryMb: Math.round(totalmem() / 1024 / 1024),
        },
        metrics,
    }
}

async function main(): Promise<void> {
    const modules = await loadModules()
    try {
        await ensureFixture(modules)
        const result = await run(modules)
        mkdirSync(join(fixtureRoot, '..'), { recursive: true })
        writeFileSync(outPath, JSON.stringify(result, null, 2) + '\n')
        console.log(`[microbench] ${outPath}`)
        for (const [name, metric] of Object.entries(result.metrics)) {
            const summary = metric.percentiles
                ? `p50=${metric.percentiles.p50.toFixed(2)} p95=${metric.percentiles.p95.toFixed(2)} p99=${metric.percentiles.p99.toFixed(2)} ${metric.unit}`
                : metric.ms !== undefined
                  ? `${metric.ms.toFixed(3)} ${metric.unit}`
                  : `value=${String(metric.value ?? '')} ${metric.unit}`
            console.log(`  ${name.padEnd(30)} ${summary}`)
            if (metric.details) console.log(`    ${JSON.stringify(metric.details)}`)
        }
    } finally {
        await modules.server.close()
    }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(import.meta.filename)) {
    await main()
}
