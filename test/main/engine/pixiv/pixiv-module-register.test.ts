import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import type { Router } from '../../../../src/renderer/contracts'
import { openAppDatabase } from '../../../../src/main/data/database/index.ts'
import { registerPixivModule } from '../../../../src/main/domain/pixiv/module.ts'

describe('Pixiv 模块注册', () => {
    it('在 0.4.0 目标库上完成注册，总览与标签查询可正常执行', async () => {
        const dataDir = mkdtempSync(join(tmpdir(), 'picturex-pixiv-register-'))
        const core = openAppDatabase(join(dataDir, 'app.db'))
        const registeredRoutes: unknown[] = []
        const handlers = new Map<string, (ctx: never) => unknown>()
        const router = {
            on(route: { command?: string }, handler?: (ctx: never) => unknown) {
                registeredRoutes.push(route)
                if (route.command && handler) {
                    handlers.set(route.command, handler)
                }
                return router
            },
        } as unknown as Router
        let dispose: (() => void) | undefined
        try {
            dispose = registerPixivModule({
                dataDir,
                database: core,
                router,
                taskCenter: {} as never,
                mediaSecret: 'test-secret',
                logger: {
                    debug: () => undefined,
                    info: () => undefined,
                    warn: () => undefined,
                    error: () => undefined,
                },
                emit: () => undefined,
                registerTaskLauncher: () => () => undefined,
                onAlbumDeleted: () => () => undefined,
                onAlbumUnlinked: () => () => undefined,
            })
            expect(registeredRoutes.length).toBeGreaterThan(0)
            const overview = await handlers.get('getPixivOverview')?.({} as never)
            expect(overview).toMatchObject({ works: { local: 0, total: 0 } })
            const tags = await handlers.get('listPixivTags')?.({ query: { limit: 60 } } as never)
            expect(tags).toMatchObject({ total: 0, items: [] })
            const authors = await handlers.get('listPixivAuthors')?.({
                query: { limit: 60 },
            } as never)
            expect(authors).toMatchObject({ total: 0, items: [] })
            const author = await handlers.get('getPixivAuthor')?.({
                params: { userId: '123' },
            } as never)
            expect(author).toMatchObject({ userId: '123' })
            const tag = await handlers.get('getPixivTag')?.({ params: { tag: 'test' } } as never)
            expect(tag).toMatchObject({ tag: 'test' })
            const pixivPath = join(dataDir, 'pixiv.db')
            expect(existsSync(pixivPath)).toBe(true)
            const database = new DatabaseSync(pixivPath, { readOnly: true })
            try {
                const tables = (
                    database.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as {
                        name: string
                    }[]
                )
                    .map((row) => row.name)
                    .filter((name) => !name.startsWith('sqlite_'))
                expect(tables.sort()).toEqual([
                    'pixiv_authors',
                    'pixiv_illust_pages',
                    'pixiv_illust_tags',
                    'pixiv_illusts',
                    'pixiv_sync_queue',
                    'pixiv_tags',
                ])
            } finally {
                database.close()
            }
            const writer = new DatabaseSync(pixivPath)
            writer.exec(`
                INSERT INTO pixiv_illusts (illust_id, title, user_name, page_count, updated_at,
                    user_id, fetched_at, status, illust_type, x_restrict, stats_json, description,
                    origin, has_local_ever)
                VALUES ('123', '作品标题', '作者', 1, 1, '42', 1, 'ok', 'illust', 0, '{}', '', 'local', 0);
                INSERT INTO pixiv_tags (tag, translated_name, cover_source)
                VALUES ('tag-a', '标签A', '');
                INSERT INTO pixiv_illust_tags (illust_id, position, pixiv_tag_id)
                VALUES ('123', 0, 1);
                INSERT INTO pixiv_authors (user_id, user_name, avatar_url)
                VALUES ('42', '作者', 'https://i.pximg.net/avatar.jpg');
            `)
            writer.close()
            const seededOverview = await handlers.get('getPixivOverview')?.({} as never)
            expect(seededOverview).toMatchObject({ works: { local: 1, total: 1 } })
            const seededWorks = await handlers.get('listPixivWorks')?.({
                query: { limit: 60, sort: 'updated', direction: 'desc' },
            } as never)
            expect(seededWorks).toMatchObject({
                total: 1,
                items: [
                    {
                        title: '作品标题',
                        tags: ['tag-a'],
                        translatedTags: ['标签A'],
                    },
                ],
            })
            const seededByTag = await handlers.get('listPixivWorks')?.({
                query: { limit: 60, tag: 'tag-a' },
            } as never)
            expect(seededByTag).toMatchObject({ total: 1, items: [{ illustId: '123' }] })
            const seededWork = await handlers.get('getPixivWork')?.({
                params: { illustId: '123' },
            } as never)
            expect(seededWork).toMatchObject({
                illustId: '123',
                tags: ['tag-a'],
                translatedTags: ['标签A'],
            })
            const seededTags = await handlers.get('listPixivTags')?.({
                query: { limit: 60 },
            } as never)
            expect(seededTags).toMatchObject({ total: 1, items: [{ tag: 'tag-a', works: 1 }] })
            const seededAuthors = await handlers.get('listPixivAuthors')?.({
                query: { limit: 60 },
            } as never)
            expect(seededAuthors).toMatchObject({ total: 1, items: [{ userId: '42' }] })
            const seededAuthor = await handlers.get('getPixivAuthor')?.({
                params: { userId: '42' },
            } as never)
            expect(seededAuthor).toMatchObject({ userId: '42', userName: '作者' })
            const seededTag = await handlers.get('getPixivTag')?.({
                params: { tag: 'tag-a' },
            } as never)
            expect(seededTag).toMatchObject({ tag: 'tag-a', works: 1 })
        } finally {
            dispose?.()
            core.close()
            const cacheDb = await import('../../../../src/main/domain/pixiv/cache-db.ts')
            cacheDb.closeAllPixivCacheDatabases()
            rmSync(dataDir, { recursive: true, force: true })
        }
    })
})
