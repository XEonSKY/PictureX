import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
    pixivExportManifestSchema,
    pixivExportSeriesSchema,
    type PixivExportManifest,
    type PixivExportManifestWork,
    type PixivExportResult,
    type PixivExportSeries,
} from '@picturex/contracts'
import type { AppDatabase } from '@picturex/core/db'
import { collectPixivExport } from './works'
import { pixivExportDir } from './paths'
import { createZip } from '@picturex/core/utils/zip'

/** 导出目录名，位于数据目录下。 */

/** 导出清单版本号。 */
const MANIFEST_VERSION = 1

/**
 * 生成导出文件名里的时间戳。
 *
 * 用 ISO 时间去掉分隔符里的冒号与点，保证在 Windows 上也是合法文件名。
 *
 * @param date 导出时间
 * @returns 形如 20261128T184553123 的时间戳
 */
function timestampOf(date: Date): string {
    return date.toISOString().replace(/[-:]/g, '').replace('.', '').replace('Z', '')
}

/** 导出包内的 SQLite 文件名。 */
const databaseEntry = 'pixiv.sqlite'

/**
 * 把导出快照写成 SQLite 数据库。
 *
 * 用单表 payload 保存四类 JSON 行，既保留原有字段形状，又让导入端可以按 kind/ordinal
 * 流式读取；数据库本身随 zip 压缩，扩展名为 .pxp。
 *
 * @param snapshot 导出快照
 * @param manifest 清单
 * @param path 临时数据库路径
 * @returns 无
 */
function writeSnapshotDatabase(
    snapshot: ReturnType<typeof collectPixivExport>,
    manifest: unknown,
    path: string,
): void {
    const database = new DatabaseSync(path)
    try {
        database.exec(`
            PRAGMA journal_mode = OFF;
            CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE payload (
                kind TEXT NOT NULL,
                ordinal INTEGER NOT NULL,
                json TEXT NOT NULL,
                PRIMARY KEY (kind, ordinal)
            );
        `)
        const meta = database.prepare('INSERT INTO meta (key, value) VALUES (?, ?)')
        meta.run('format', 'picturex-pixiv')
        meta.run('version', String(MANIFEST_VERSION))
        meta.run('manifest', JSON.stringify(manifest))
        const insert = database.prepare(
            'INSERT INTO payload (kind, ordinal, json) VALUES (?, ?, ?)',
        )
        const kinds: [string, readonly unknown[]][] = [
            ['works', snapshot.works],
            ['authors', snapshot.authors],
            ['tags', snapshot.tags],
            ['links', snapshot.links],
        ]
        for (const [kind, rows] of kinds) {
            rows.forEach((row, index) => {
                insert.run(kind, index, JSON.stringify(row))
            })
        }
    } finally {
        database.close()
    }
}

/**
 * 把单件作品映射为导出清单条目。
 *
 * @param work 本地作品详情（含分页映射）
 * @returns 导出清单里的作品条目
 */
function toManifestWork(
    work: ReturnType<typeof collectPixivExport>['works'][number],
): PixivExportManifestWork {
    return {
        illustId: work.illustId,
        title: work.title,
        userName: work.userName,
        userId: work.userId,
        pageCount: work.pageCount,
        xRestrict: work.xRestrict,
        illustType: work.illustType,
        createDate: work.createDate,
        fetchedAt: work.fetchedAt,
        seriesId: work.series?.id ?? null,
        seriesTitle: work.series?.title ?? null,
        seriesOrder: work.series?.order ?? null,
        localPages: work.localPages,
        assetCount: work.assetCount,
        pages: work.pages.map((page) => ({
            pageIndex: page.pageIndex,
            albumId: page.albumId,
            seq: page.seq,
        })),
    }
}

/**
 * 把系列 ID 转成 zip 内的安全文件名。
 *
 * 系列 ID 通常全是数字，这里仍统一编码，避免非法字符进入条目路径。
 *
 * @param id 系列 ID
 * @returns 形如 series/123 的条目前缀
 */
function seriesEntryBase(id: string): string {
    return `series/${encodeURIComponent(id)}`
}

/**
 * 把本地全部 Pixiv 数据导出为一个 store-only zip。
 * zip 内含 SQLite 快照、manifest.json、按系列拆分的 series/<id>.json 与 README，
 * 不含图片本体：作品元数据与本地页映射足够重建索引，图片仍留在相册目录里，
 * 避免导出包变成几十 GB。
 *
 * @param database 应用数据库
 * @param dataDir 数据目录，导出文件写在其中的 exports 子目录
 * @param now 导出时间，默认当前时间
 * @returns 导出结果（路径、计数与字节数）
 * @throws {Error} 目录创建或文件写入失败时抛出
 */
export function exportPixivData(
    database: AppDatabase,
    dataDir: string,
    now: Date = new Date(),
): PixivExportResult {
    const snapshot = collectPixivExport(database)
    const exportedAt = now.toISOString()
    const metaManifest = {
        version: MANIFEST_VERSION,
        exportedAt,
        counts: {
            works: snapshot.works.length,
            authors: snapshot.authors.length,
            tags: snapshot.tags.length,
            links: snapshot.links.length,
        },
    }
    const works = snapshot.works.map(toManifestWork)
    const manifest: PixivExportManifest = pixivExportManifestSchema.parse({
        format: 'picturex-pixiv-manifest',
        version: 1,
        exportedAt,
        counts: metaManifest.counts,
        works,
    })
    // 系列文件按 seriesOrder 升序，单篇作品没有系列、不生成文件。
    const seriesGroups = new Map<string, { title: string; works: PixivExportManifestWork[] }>()
    for (const work of works) {
        if (work.seriesId === null) {
            continue
        }
        const group = seriesGroups.get(work.seriesId) ?? {
            title: work.seriesTitle ?? '',
            works: [],
        }
        group.works.push(work)
        seriesGroups.set(work.seriesId, group)
    }
    const seriesDocuments: PixivExportSeries[] = [...seriesGroups.entries()]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([id, group]) => {
            const sorted = [...group.works].sort((left, right) => {
                const leftOrder = left.seriesOrder ?? Number.MAX_SAFE_INTEGER
                const rightOrder = right.seriesOrder ?? Number.MAX_SAFE_INTEGER
                return leftOrder === rightOrder
                    ? left.illustId.localeCompare(right.illustId)
                    : leftOrder - rightOrder
            })
            return pixivExportSeriesSchema.parse({
                format: 'picturex-pixiv-series',
                version: 1,
                id,
                title: group.title,
                exportedAt,
                works: sorted,
            })
        })
    const readme = [
        'PictureX Pixiv local data export',
        '',
        'pixiv.sqlite   meta table holds the export manifest (version, exportedAt, counts);',
        '               payload table holds works/authors/tags/links rows as JSON, ordered by kind.',
        'manifest.json  full work list with grading, series and local page mappings.',
        'series/        one JSON per series, works ordered by series order.',
        '',
        'No image files are included. Timestamps are milliseconds since the Unix epoch.',
        '',
    ].join('\n')
    const directory = pixivExportDir(dataDir)
    mkdirSync(directory, { recursive: true })
    const stamp = timestampOf(now)
    const tempDatabase = join(directory, `.pixiv-export-${stamp}.sqlite`)
    writeSnapshotDatabase(snapshot, metaManifest, tempDatabase)
    let databaseBytes: Buffer
    try {
        databaseBytes = readFileSync(tempDatabase)
    } finally {
        rmSync(tempDatabase, { force: true })
    }
    const seriesEntries = seriesDocuments.map((document) => ({
        name: `${seriesEntryBase(document.id)}.json`,
        data: Buffer.from(JSON.stringify(document), 'utf8'),
    }))
    const zip = createZip(
        [
            { name: databaseEntry, data: databaseBytes },
            { name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest), 'utf8') },
            ...seriesEntries,
            { name: 'README.txt', data: Buffer.from(readme, 'utf8') },
        ],
        now,
    )
    const path = join(directory, `pixiv-${stamp}.pxp`)
    writeFileSync(path, zip)
    const bytes = statSync(path).size
    return {
        path,
        works: snapshot.works.length,
        authors: snapshot.authors.length,
        tags: snapshot.tags.length,
        bytes,
    }
}
