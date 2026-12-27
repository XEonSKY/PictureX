import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { openAppDatabase } from '../../../src/main/data/database/index.ts'
import { seedSampleData } from '../../../src/main/kernel-helpers.ts'
import { createEngineReader } from '../../../src/main/kernel-read.ts'
import { createQueryPool } from '../../../src/main/query/query-pool.ts'
import { createQueryRuntime, executeQueryTask } from '../../../src/main/query/runtime.ts'

describe('同进程只读查询执行器', () => {
    it('worker 路径与内联路径共用执行函数，结果一致且可结构化克隆', async () => {
        const dataDir = mkdtempSync(join(tmpdir(), 'picturex-query-worker-'))
        const database = openAppDatabase(join(dataDir, 'app.db'))
        try {
            seedSampleData(database, dataDir)
            const mediaSecret = 'query-worker-test-secret'
            const runtime = createQueryRuntime(dataDir, mediaSecret)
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
                const pool = createQueryPool({
                    enabled: false,
                    dataDir,
                    mediaSecret,
                    inlineRuntime: { database, mediaSecret, reader: inlineReader },
                    logger: { warn: () => undefined },
                })
                try {
                    const fromPool = await pool.run('listLibraryAssets', libraryParams)
                    expect(fromWorkerRuntime).toEqual(fromPool)
                    expect(fromPool.total).toBe(18)
                    expect(fromPool.rows).toHaveLength(5)
                    expect(fromPool.nextCursor).not.toBeNull()
                    // 结果必须是纯数据：跨线程传递依赖结构化克隆。
                    expect(() => structuredClone(fromPool)).not.toThrow()
                } finally {
                    await pool.close()
                }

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
            } finally {
                runtime.close()
            }
        } finally {
            database.close()
            rmSync(dataDir, { recursive: true, force: true })
        }
    })
})
