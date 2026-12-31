import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
    createAlbumIndexJson,
    flushAlbumIndexJsonWrites,
    readAlbumIndexJson,
    updateAlbumIndexJsonCoalesced,
    writeAlbumIndexJson,
} from '../../../../src/main/data/album/index-json.ts'

const dirs: string[] = []

afterEach(() => {
    flushAlbumIndexJsonWrites()
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('相册计元数据去抖写', () => {
    it('窗口内读取立即看到最新值，磁盘只保留最后一次原子写', () => {
        const dir = mkdtempSync(join(tmpdir(), 'picturex-meta-coalesce-'))
        dirs.push(dir)
        writeAlbumIndexJson(dir, createAlbumIndexJson({ albumId: 1, name: 'Album', now: 100 }))
        updateAlbumIndexJsonCoalesced(dir, (current) => ({
            ...current,
            counts: { ...current.counts, files: 1 },
        }))
        updateAlbumIndexJsonCoalesced(dir, (current) => ({
            ...current,
            counts: { ...current.counts, files: 2 },
            maxFileId: 2,
        }))
        expect(readAlbumIndexJson(dir).counts.files).toBe(2)
        expect(JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8')).counts.files).toBe(0)
        expect(flushAlbumIndexJsonWrites()).toBe(1)
        expect(JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8')).counts.files).toBe(2)
    })
})
