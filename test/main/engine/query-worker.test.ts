import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { openAppDatabase } from '../../../src/main/data/database/index.ts'
import { seedSampleData } from '../../../src/main/kernel-helpers.ts'
import { createEngineReader } from '../../../src/main/kernel-read.ts'
import { createQueryPool } from '../../../src/main/query/query-pool.ts'
import { createQueryRuntime, executeQueryTask } from '../../../src/main/query/runtime.ts'
import { openSqliteDatabase } from '../../../src/main/data/database/sqlite.ts'
import {
    pixivDatabaseSchemaSql,
    pixivDatabaseSchemaVersion,
} from '../../../src/main/data/database/pixiv-schema.ts'
import { currentLocalMatchVersion } from '../../../src/main/domain/pixiv/local-match.ts'

describe('同进程只读查询执行器', () => {
    it('worker 路径与内联路径共用执行函数，结果一致且可结构化克隆', async () => {
        const dataDir = mkdtempSync(join(tmpdir(), 'picturex-query-worker-'))
        const database = openAppDatabase(join(dataDir, 'app.db'))
        try {
            seedSampleData(database, dataDir)
            const mediaSecret = 'query-worker-test-secret'
            const pixivWriter = openSqliteDatabase(join(dataDir, 'pixiv.db'), {
                schema: pixivDatabaseSchemaSql,
                schemaVersion: pixivDatabaseSchemaVersion,
                foreignKeys: false,
            })
            pixivWriter.handle.exec(`
                INSERT INTO pixiv_illusts (illust_id, title, user_name, page_count, updated_at,
                    user_id, fetched_at, status, illust_type, x_restrict, stats_json, description,
                    origin, has_local_ever)
                VALUES ('101', '标题', '作者', 1, 1, '9', 1, 'ok', 'illust', 0, '{}', '', 'local', 0);
                INSERT INTO pixiv_tags (tag, translated_name, cover_source) VALUES ('tag-a', '标签A', '');
                INSERT INTO pixiv_illust_tags (illust_id, position, pixiv_tag_id) VALUES ('101', 0, 1);
                INSERT INTO pixiv_authors (user_id, user_name) VALUES ('9', '作者');
            `)
            pixivWriter.close()
            const runtime = createQueryRuntime(dataDir, mediaSecret)
            let pool: ReturnType<typeof createQueryPool> | null = null
            try {
                const libraryParams = {
                    limit: 5,
                    cursor: null,
                    tagRefs: [],
                    keyword: '',
                    favoriteOnly: false,
                    pixivOnly: false,
                }
                const fromWorkerRuntime = (await executeQueryTask(runtime, {
                    kind: 'listLibraryAssets',
                    payload: libraryParams,
                })) as { rows: unknown[]; total: number; nextCursor: string | null }
                const inlineReader = createEngineReader({
                    database,
                    mediaSecret,
                    logger: { info: () => undefined, warn: () => undefined },
                })
                pool = createQueryPool({
                    enabled: false,
                    dataDir,
                    mediaSecret,
                    inlineRuntime: {
                        dataDir,
                        database,
                        mediaSecret,
                        reader: inlineReader,
                    },
                    logger: { warn: () => undefined },
                })
                const fromPool = await pool.run('listLibraryAssets', libraryParams)
                expect(fromWorkerRuntime).toEqual(fromPool)
                expect(fromPool.total).toBe(18)
                expect(fromPool.rows).toHaveLength(5)
                expect(fromPool.nextCursor).not.toBeNull()
                // 图库列表行是精简 DTO：不带详情字段，可直接用于摘要生成。
                for (const row of fromPool.rows) {
                    expect(row).not.toHaveProperty('meta_json')
                    expect(row).not.toHaveProperty('sha256')
                    expect(row).not.toHaveProperty('phash')
                    expect(row).not.toHaveProperty('mime')
                }
                // 结果必须是纯数据：跨线程传递依赖结构化克隆。
                expect(() => structuredClone(fromPool)).not.toThrow()

                const albums = (await executeQueryTask(runtime, {
                    kind: 'listAlbums',
                    payload: {
                        limit: 50,
                        sort: 'updated',
                        ascending: false,
                        cursor: null,
                        search: '',
                    },
                })) as { items: unknown[]; total: number }
                expect(albums.items.length).toBeGreaterThanOrEqual(3)
                expect(albums.total).toBeGreaterThanOrEqual(3)

                const tags = await executeQueryTask(runtime, {
                    kind: 'queryTags',
                    payload: { query: { limit: 60 } },
                })
                expect(tags).toMatchObject({ items: [], total: 0, nextCursor: null })

                const duplicates = (await executeQueryTask(runtime, {
                    kind: 'duplicateGroups',
                    payload: { albumId: 1 },
                })) as { groups: unknown[]; total: number }
                expect(duplicates).toMatchObject({ groups: [], total: 0 })

                const version = currentLocalMatchVersion()
                const worksPayload = {
                    query: {
                        limit: 60,
                        tag: 'tag-a',
                        sort: 'updated' as const,
                        direction: 'desc' as const,
                    },
                    allowR18: false,
                    version,
                }
                const pixivWorks = (await executeQueryTask(runtime, {
                    kind: 'listPixivWorks',
                    payload: worksPayload,
                })) as { items: { illustId: string; tags: string[] }[]; total: number }
                expect(pixivWorks.total).toBe(1)
                expect(pixivWorks.items[0]).toMatchObject({
                    illustId: '101',
                    tags: ['tag-a'],
                })
                expect(() => structuredClone(pixivWorks)).not.toThrow()
                const worksInline = await pool.run('listPixivWorks', worksPayload)
                expect(worksInline).toEqual(pixivWorks)

                const pixivTags = (await executeQueryTask(runtime, {
                    kind: 'listPixivTags',
                    payload: { query: { limit: 60 }, version },
                })) as { items: { tag: string; works: number }[]; total: number }
                expect(pixivTags.total).toBe(1)
                expect(pixivTags.items[0]).toMatchObject({ tag: 'tag-a', works: 1 })

                const pixivAuthors = (await executeQueryTask(runtime, {
                    kind: 'listPixivAuthors',
                    payload: { query: { limit: 60 }, version },
                })) as { items: { userId: string }[] }
                expect(pixivAuthors.items[0]).toMatchObject({ userId: '9' })

                const overview = (await executeQueryTask(runtime, {
                    kind: 'readPixivOverview',
                    payload: { version },
                })) as { works: { local: number; total: number } }
                expect(overview.works.local).toBe(1)
                expect(overview.works.total).toBeGreaterThanOrEqual(1)
            } finally {
                await pool?.close()
                runtime.close()
            }
        } finally {
            database.close()
            rmSync(dataDir, { recursive: true, force: true })
        }
    })
})
