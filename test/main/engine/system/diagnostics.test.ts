import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Router } from '../../../../src/renderer/contracts'
import { openAppDatabase } from '../../../../src/main/data/database/index.ts'
import {
    closeAllThumbsDatabases,
    openThumbsCacheDatabase,
} from '../../../../src/main/data/database/thumbs.ts'
import { registerSystemRoutes } from '../../../../src/main/domain/system.route.ts'

const tempDirs: string[] = []

afterEach(() => {
    closeAllThumbsDatabases()
    for (const dir of tempDirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true })
    }
})

describe('系统诊断', () => {
    it('缩略图统计来自 thumbs.cache.db 各尺寸表，而不是旧的 thumb_index', async () => {
        const dataDir = mkdtempSync(join(tmpdir(), 'picturex-diagnostics-'))
        tempDirs.push(dataDir)
        const core = openAppDatabase(join(dataDir, 'app.db'))
        const handlers = new Map<string, (ctx: never) => unknown>()
        const router = {
            on(route: { command?: string }, handler?: (ctx: never) => unknown) {
                if (route.command && handler) {
                    handlers.set(route.command, handler)
                }
                return router
            },
        } as unknown as Router
        const thumbs = openThumbsCacheDatabase(join(dataDir, 'cache'))
        thumbs.handle.exec(`
            INSERT INTO thumbs (album_id, asset_seq, size, part, state, updated_at)
            VALUES (1, 3, 540, 0, 'failed', 1);
            INSERT INTO thumbs (album_id, asset_seq, size, part, state, updated_at)
            VALUES (1, 1, 540, 0, 'ok', 1), (1, 2, 1200, 0, 'failed', 1);
        `)
        try {
            registerSystemRoutes(router, {
                startedAt: Date.now(),
                database: core,
                mediaCacheRoot: join(dataDir, 'cache'),
                dbPath: core.path,
                options: { dataDir },
            })
            const diagnostics = (await handlers.get('getDiagnostics')?.({} as never)) as {
                thumb: { rows: number; failed: number; packBytes: number }
            }
            expect(diagnostics.thumb).toMatchObject({ rows: 3, failed: 2 })
        } finally {
            core.close()
        }
    })
})
