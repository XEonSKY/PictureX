import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
    inspectLocalFile,
    isLocalFileReady,
    logLocalFileIssueOnce,
    readLocalFileSafely,
    resetLocalFileIssueLog,
} from '../../../../../src/main/engine/data/media/local-file.ts'

/** 用例独占临时目录。 */
let workDir: string | undefined

beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), 'picturex-local-file-'))
    resetLocalFileIssueLog()
})

afterEach(() => {
    vi.restoreAllMocks()
    if (workDir) {
        rmSync(workDir, { recursive: true, force: true })
        workDir = undefined
    }
})

/**
 * 在临时目录里写一个文件。
 *
 * @param name 文件名
 * @param content 文件内容
 * @returns 绝对路径
 */
function writeFile(name: string, content: Buffer | string): string {
    const path = join(workDir as string, name)
    writeFileSync(path, content)
    return path
}

describe('inspectLocalFile', () => {
    it('目录或文件缺失时返回 missing，不抛异常', () => {
        const missingDir = join(workDir as string, 'not-created', 'pack.pack')
        expect(inspectLocalFile(missingDir).state).toBe('missing')
        expect(isLocalFileReady(missingDir)).toBe(false)
        expect(readLocalFileSafely(missingDir)).toBeNull()
    })

    it('目录被删后按缺失处理', () => {
        mkdirSync(join(workDir as string, 'cache'), { recursive: true })
        const path = writeFile(join('cache', 'pack.pack'), 'payload')
        rmSync(join(workDir as string, 'cache'), { recursive: true, force: true })
        expect(inspectLocalFile(path).state).toBe('missing')
    })

    it('空文件返回 empty', () => {
        const path = writeFile('empty.pack', '')
        expect(inspectLocalFile(path).state).toBe('empty')
    })

    it('被截断到不足最小字节数时返回 invalid', () => {
        const path = writeFile('truncated.pack', 'ab')
        expect(inspectLocalFile(path, { minBytes: 8 }).state).toBe('invalid')
        expect(inspectLocalFile(path, { minBytes: 8 }).size).toBe(2)
    })

    it('魔数匹配时 ready，不匹配或不足时 invalid', () => {
        const magic = Buffer.from('PXTHUMB1')
        const ready = writeFile('ready.pack', Buffer.concat([magic, Buffer.from('data')]))
        const wrong = writeFile(
            'wrong.pack',
            Buffer.concat([Buffer.from('NOTMAGIC'), Buffer.alloc(8)]),
        )
        const short = writeFile('short.pack', magic.subarray(0, 4))

        expect(inspectLocalFile(ready, { minBytes: magic.length + 1, magic }).state).toBe('ready')
        expect(inspectLocalFile(wrong, { magic }).state).toBe('invalid')
        expect(inspectLocalFile(short, { magic }).state).toBe('invalid')
    })

    it('能读回小文件内容并拒绝超过上限的文件', () => {
        const path = writeFile('index.json', '{"version":1}')
        expect(readLocalFileSafely(path)?.toString()).toBe('{"version":1}')
        expect(readLocalFileSafely(path, 4)).toBeNull()
    })
})

describe('logLocalFileIssueOnce', () => {
    it('同一键只写一条日志', () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
        expect(logLocalFileIssueOnce('thumbs:abc|256', '缩略图 pack 缺失')).toBe(true)
        expect(logLocalFileIssueOnce('thumbs:abc|256', '缩略图 pack 缺失')).toBe(false)
        expect(warn).toHaveBeenCalledTimes(1)
    })
})
